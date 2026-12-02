// The only file of the main process that touches ipcMain (enforced by ESLint): it registers the
// handlers of @control-center/ipc-contract behind the sender check, and pushes the contract
// events to the trusted windows only (ADR 0007).
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  e2eConfirmContainerAction,
  e2eConfirmEdit,
  e2eConfirmFork,
  e2eConfirmFullAccess,
  e2eConfirmTestSuite,
  e2eDockerPipe,
  e2eMachineSnapshot,
  e2eOllamaPort,
} from '#e2e-faults';
import { dirname, join, win32 } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  webContents,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
  type WebContentsDidStartNavigationEventParams,
} from 'electron';
import { autoUpdater } from 'electron-updater';
import { contract, type Handlers } from '@control-center/ipc-contract';
import {
  createEventEmitter,
  registerIpcHandlers,
  type Emit,
  type EventReceiver,
} from '@control-center/ipc-contract/main';
import { createDiffTracker } from './agents/diff-tracker';
import { createAgentPreferences } from './agents/preferences';
import type { EditConfirmRequest, FullAccessRequest } from './agents/service';
import { CONFIRM_BUTTON as EDIT_CONFIRM_BUTTON, editDialog } from './claude/dialogs';
import { describeWorktree, worktreeKey } from './agents/worktree';
import { createCapabilityService } from './capabilities/service';
import { resolveClaude, resolveHookNode } from './claude/cli';
import { createClaudeDiscovery } from './claude/discovery';
import { createClaudeService } from './claude/service';
import { resolveCodex } from './codex/cli';
import { createCodexDiscovery } from './codex/discovery';
import { createCodexService } from './codex/service';
import type { ErrorsService } from './errors/service';
import {
  CONFIRM_BUTTON as FORK_CONFIRM_BUTTON,
  forkDialog,
  type ForkConfirmRequest,
} from './fork/dialogs';
import { createForkService } from './fork/service';
import { openExternalSafely } from './hardening';
import { fail as failGit, GitFailure } from './git/repository';
import { createGitService } from './git/service';
import { createDockerEngine, DOCKER_PIPE, readDockerStats } from './infra/docker';
import { createDockerService, type ContainerActionRequest } from './infra/docker-service';
import { createErrorExplainer } from './infra/explain-error';
import {
  CONFIRM_BUTTON,
  containerActionDialog,
  enableContainerActionsDialog,
} from './infra/dialogs';
import { createInfraSettings, saveInfraSettings } from './infra/settings';
import { createMachineSnapshotReader } from './infra/snapshot';
import { coalesce, makeFailureRouter } from './ipc-events';
import { createProjectService } from './project/service';
import { isAppUrl } from './security/urls';
import { createTerminalService } from './terminal/service';
import { CONFIRM_BUTTON as TESTS_CONFIRM_BUTTON, testSuiteDialog } from './tests/dialogs';
import { createTestService, type TestConfirmRequest } from './tests/service';
import { createTestSuiteStore } from './tests/store';
import { resolveShell } from './terminal/shells';
import { createUpdateService } from './updates/service';
import { openInEditor } from './workspace/editor';
import { resolveWorkspaceFile, resolveWorkspaceRoot } from './workspace/paths';
import { createWorkspaceService } from './workspace/service';
import { readSourceLocation } from './workspace/source';

/** Windows created by the app itself; IPC from any other WebContents is refused. */
const trustedWindowIds = new Set<number>();

export function trustWindow(win: BrowserWindow): void {
  const id = win.id;
  trustedWindowIds.add(id);
  win.on('closed', () => trustedWindowIds.delete(id));
}

/**
 * A sender is trusted only if it is the top-level frame of one of the app's windows and is
 * showing an app URL (app://control-center, or the dev server in development).
 */
export function makeSenderCheck(devServer: URL | null) {
  return (event: IpcMainInvokeEvent): boolean => {
    const frame = event.senderFrame;
    if (!frame || frame.parent !== null) return false;
    if (!isAppUrl(frame.url, devServer)) return false;
    const win = BrowserWindow.fromWebContents(event.sender);
    return win !== null && trustedWindowIds.has(win.id) && win.webContents === event.sender;
  };
}

function makeHandlers(
  errors: ErrorsService,
  updates: ReturnType<typeof createUpdateService>,
  workspace: Handlers['workspace'],
  terminal: Handlers['terminal'],
  claude: Handlers['claude'],
  codex: Handlers['codex'],
  agents: Handlers['agents'],
  capabilities: Handlers['capabilities'],
  git: Handlers['git'],
  tests: Handlers['tests'],
  fork: Handlers['fork'],
  project: Handlers['project'],
  infra: Handlers['infra'],
): Handlers {
  return {
    app: {
      getInfo: () => ({
        name: app.getName(),
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        platform: process.platform,
        packaged: app.isPackaged,
      }),
      getUpdateStatus: updates.getStatus,
      setUpdateEnabled: ({ enabled }) => updates.setEnabled(enabled),
      restartToUpdate: updates.restart,
    },
    errors: {
      list: () => ({ revision: errors.store.revision, groups: errors.store.list() }),
      reportRenderer: (report) => errors.reportRenderer(report),
      copyReport: () => {
        const { text, groups } = errors.buildReport();
        // The text is already redacted. The main process writes it: the renderer has no
        // clipboard permission.
        clipboard.writeText(text);
        return { copied: true, groups };
      },
      clear: () => ({ cleared: errors.store.clear() }),
    },
    shell: {
      openExternal: async ({ url }) => ({ opened: await openExternalSafely(url) }),
    },
    workspace,
    terminal,
    claude,
    codex,
    agents,
    capabilities,
    git,
    tests,
    fork,
    project,
    infra,
  };
}

/** In a packaged app, the copy that electron-builder extracts next to app.asar (asarUnpack). */
const unpacked = (path: string) => path.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');

/** The Tree-sitter runtime and grammars ship as files of a runtime dependency (ADR 0012). */
function treeSitterDir(): string {
  return unpacked(dirname(createRequire(__filename).resolve('@vscode/tree-sitter-wasm')));
}

/**
 * The hook script: from source in a development or test build (Node strips the types), a bundled
 * copy next to the app in a packaged one (phase 10; until then packaged sessions run on the
 * stream alone).
 */
function hookScript(projectRoot: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'hooks-bridge', 'bin.mjs')
    : join(projectRoot, 'packages', 'hooks-bridge', 'src', 'bin.ts');
}

/**
 * The receivers of push events: the same windows whose IPC is trusted, still alive and still
 * showing an app URL. `webContents.send` reaches the top-level frame only.
 */
export function trustedReceivers(devServer: URL | null, owner?: number): EventReceiver[] {
  const out: EventReceiver[] = [];
  for (const id of trustedWindowIds) {
    const win = BrowserWindow.fromId(id);
    if (!win || win.isDestroyed()) continue;
    const contents = win.webContents;
    if (owner !== undefined && contents.id !== owner) continue;
    if (contents.isDestroyed() || !isAppUrl(contents.getURL(), devServer)) continue;
    out.push({ send: (channel, payload) => contents.send(channel, payload) });
  }
  return out;
}

const PROVIDER_LABEL = { claude: 'Claude', codex: 'Codex' } as const;
const FULL_ACCESS_DETAIL = {
  claude:
    "From the next turn, Claude runs every tool without asking (permission mode bypassPermissions): edits, commands and network access, inside and outside this folder, with your account's rights.",
  codex:
    "From the next turn, Codex runs without approvals and without its sandbox (approval policy never, danger-full-access): edits, commands and network access, inside and outside this folder, with your account's rights.",
} as const;

/**
 * The native dialog before a session runs at Full access (phase 5j.1, ADR 0023). It belongs to
 * the main process, so a renderer cannot answer it; Cancel is the default and the answer to Esc.
 * The E2E build answers it from an environment switch (see errors/faults.ts); other builds have none.
 */
async function confirmFullAccess(owner: number, request: FullAccessRequest): Promise<boolean> {
  const scripted = e2eConfirmFullAccess();
  if (scripted !== undefined) return scripted;
  const contents = webContents.fromId(owner);
  const win = contents && !contents.isDestroyed() ? BrowserWindow.fromWebContents(contents) : null;
  if (!win || win.isDestroyed() || !trustedWindowIds.has(win.id)) return false;
  const label = PROVIDER_LABEL[request.provider];
  const { name, branch } = request.worktree;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Full access',
    message: `Give ${label} full access in ${name}${branch ? ` (${branch})` : ''}?`,
    detail: `${FULL_ACCESS_DETAIL[request.provider]}\n\nIt applies to this session only, until you choose another level. A session reopened from the history comes back at Manual.`,
    buttons: ['Cancel', 'Enable full access'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return response === 1;
}

/**
 * The native dialog before every container action (phase 6.0, ADR 0024). It belongs to the main
 * process, so a renderer cannot answer it; its buttons and defaults are in infra/dialogs.ts. The
 * E2E build answers it from an environment switch (see errors/faults.ts); other builds have none.
 */
async function confirmContainerAction(
  owner: number,
  request: ContainerActionRequest,
  signal: AbortSignal,
): Promise<boolean> {
  const scripted = e2eConfirmContainerAction();
  if (scripted !== undefined) return scripted && !signal.aborted;
  // the page that asked is gone (closed, reloaded, navigated): the dialog closes as a Cancel
  return showConfirmation(owner, containerActionDialog(request), signal);
}

/**
 * The native dialog before Settings › Infra turns container actions on (phase 6.0, ADR 0024): the
 * renderer alone cannot turn them on.
 */
async function confirmEnableContainerActions(owner: number, signal: AbortSignal): Promise<boolean> {
  const scripted = e2eConfirmContainerAction();
  if (scripted !== undefined) return scripted && !signal.aborted;
  return showConfirmation(owner, enableContainerActionsDialog(), signal);
}

async function showConfirmation(
  owner: number,
  options: Omit<MessageBoxOptions, 'signal'>,
  signal: AbortSignal,
): Promise<boolean> {
  const win = trustedWindowOf(owner);
  if (!win || signal.aborted) return false;
  const { response } = await dialog.showMessageBox(win, { ...options, signal });
  return response === CONFIRM_BUTTON && !signal.aborted;
}

function trustedWindowOf(owner: number): BrowserWindow | null {
  const contents = webContents.fromId(owner);
  const win = contents && !contents.isDestroyed() ? BrowserWindow.fromWebContents(contents) : null;
  return win && !win.isDestroyed() && trustedWindowIds.has(win.id) ? win : null;
}

/**
 * The native dialog before a test suite runs for the first time in a workspace, or after its
 * command changed (phase 5i.1, ADR 0025): a renderer cannot allow a suite by itself.
 */
async function confirmTestSuite(owner: number, request: TestConfirmRequest): Promise<boolean> {
  const scripted = e2eConfirmTestSuite();
  if (scripted !== undefined) return scripted;
  const win = trustedWindowOf(owner);
  if (!win) return false;
  const { response } = await dialog.showMessageBox(win, testSuiteDialog(request));
  return response === TESTS_CONFIRM_BUTTON;
}

/**
 * The native dialog before arguments the user edited reach Claude (phase 5i.2, ADR 0026): the
 * renderer chooses them, so it cannot also approve them by itself.
 */
async function confirmClaudeEdit(owner: number, request: EditConfirmRequest): Promise<boolean> {
  const scripted = e2eConfirmEdit();
  if (scripted !== undefined) return scripted;
  const win = trustedWindowOf(owner);
  if (!win) return false;
  const { response } = await dialog.showMessageBox(win, editDialog(request));
  return response === EDIT_CONFIRM_BUTTON;
}

/**
 * The native dialog before a branch of a saved session is created (phase 5i.3, ADR 0027): the
 * branch writes a folder outside the workspace, so the renderer cannot create one by itself.
 */
async function confirmFork(owner: number, request: ForkConfirmRequest): Promise<boolean> {
  const scripted = e2eConfirmFork();
  if (scripted !== undefined) return scripted;
  const win = trustedWindowOf(owner);
  if (!win) return false;
  const { response } = await dialog.showMessageBox(win, forkDialog(request));
  return response === FORK_CONFIRM_BUTTON;
}

/** At most one `capabilities:changed` every this many ms: a read and its save are one reload. */
const CAPABILITIES_CHANGED_DELAY_MS = 100;
/** At most one `errors:changed` every this many ms: an error storm is one reload, not hundreds. */
const ERRORS_CHANGED_DELAY_MS = 50;

export function registerIpc(
  devServer: URL | null,
  errors: ErrorsService,
  projectRoot: string,
): () => Promise<void> {
  const reportFailure = makeFailureRouter(errors);
  const updates = createUpdateService({
    updater:
      app.isPackaged &&
      process.platform === 'win32' &&
      existsSync(join(process.resourcesPath, 'app-update.yml'))
        ? autoUpdater
        : undefined,
    dataDir: app.getPath('userData'),
    prepareForInstall: closeAgentSessions,
    changed: (status) => emit(contract.app.updateStatus, status),
    failed: () => errors.logger.warn('updater', 'update-operation-failed'),
  });
  const terminals = createTerminalService();
  const gitService = createGitService();
  const machineSnapshot = createMachineSnapshotReader();
  const infraSettings = createInfraSettings(app.getPath('userData'));
  const dockerPipe = e2eDockerPipe() ?? DOCKER_PIPE;
  const docker = createDockerService({
    engine: createDockerEngine(dockerPipe),
    settings: infraSettings,
    confirm: confirmContainerAction,
    changed: (revision) => emit(contract.infra.changed, { revision }),
    scanLogs: {
      cwd: projectRoot,
      report: (container, error, at) =>
        errors.store.record({
          origin: 'child',
          source: `${error.origin}:${container.name.slice(0, 170)} (${container.id.slice(0, 12)})`,
          kind: 'child-stderr',
          name: 'ContainerLogError',
          message: error.message,
          at,
        }),
    },
  });
  const explainError = createErrorExplainer(e2eOllamaPort());
  const projects = createProjectService({
    workerPath: unpacked(join(__dirname, 'project-worker.js')),
    wasmDir: treeSitterDir(),
    report: errors.report,
  });
  let hooksWarned = false;
  const capabilityChanged = coalesce(
    CAPABILITIES_CHANGED_DELAY_MS,
    () =>
      void capabilityService
        .list()
        .then(({ revision }) => emit(contract.capabilities.changed, { revision })),
  );
  const capabilityService = createCapabilityService({
    file: join(app.getPath('userData'), 'capabilities.json'),
    report: errors.report,
    onChanged: () => capabilityChanged.trigger(),
  });
  const claudeDiscovery = createClaudeDiscovery({
    dataDir: app.getPath('userData'),
    report: errors.report,
    program: async () => resolveClaude(),
    capabilities: capabilityService,
  });
  const codexDiscovery = createCodexDiscovery({
    dataDir: app.getPath('userData'),
    report: errors.report,
    program: () => resolveCodex(),
    capabilities: capabilityService,
    clientVersion: app.getVersion(),
  });
  /**
   * The checkpoint before a turn (4b). Since 5g.1 the session's own root is checked, not the active
   * workspace: it must still resolve to the same canonical folder (ADR 0021).
   */
  const checkpointTurn = async (
    root: string,
    workspaceId: string,
    active: () => boolean,
    create: boolean,
    key: string,
  ) => {
    const current = await resolveWorkspaceRoot(root).catch(() => null);
    if (root !== current) failGit('workspace-unavailable');
    return gitService.checkpoint(root, workspaceId, active, create, key);
  };
  /**
   * The fork point after a turn (phase 5i.3): like the checkpoint before it, only while the
   * session's root still resolves to the same canonical folder.
   */
  const endTurn = async (root: string, workspaceId: string, active: () => boolean, key: string) => {
    const current = await resolveWorkspaceRoot(root).catch(() => null);
    if (root !== current) return null;
    return gitService.endTurn(root, workspaceId, active, key);
  };
  /** A turn on a worktree waits for the end of the last one, of either provider (5i.3). */
  const settleWorktree = (key: string) => {
    const claude = claudeSessions.settled(key);
    const codex = codexSessions.settled(key);
    return claude || codex ? Promise.all([claude, codex]).then(() => undefined) : undefined;
  };
  const agentPreferences = createAgentPreferences(app.getPath('userData'));
  /** Which session changed which file, across both providers (phase 5i.1). */
  const diffs = createDiffTracker();
  const claudeSessions = createClaudeService({
    dataDir: app.getPath('userData'),
    preferences: agentPreferences.get,
    confirmFullAccess,
    confirmEdit: confirmClaudeEdit,
    report: errors.report,
    models: () => claudeDiscovery.models(),
    onCapabilities: (read) => void capabilityService.record('claude', { ...read, additive: true }),
    prepareTurn: checkpointTurn,
    endTurn,
    settle: settleWorktree,
    diffs,
    programs: async () => {
      const claude = resolveClaude();
      const node = await resolveHookNode();
      const script = hookScript(projectRoot);
      const hooks = node && existsSync(script) ? { node, script } : undefined;
      if (claude && !hooks && !hooksWarned) {
        hooksWarned = true;
        errors.report({
          origin: 'main',
          source: 'hooks-bridge',
          kind: 'claude-setup',
          name: 'HooksUnavailable',
          message: node
            ? 'The hook script is not available in this build: Claude sessions run on the stream alone'
            : 'Node.js 22.18 or later was not found on PATH: Claude sessions run without hook events',
        });
      }
      return { claude, hooks };
    },
  });
  const codexSessions = createCodexService({
    dataDir: app.getPath('userData'),
    preferences: agentPreferences.get,
    confirmFullAccess,
    report: errors.report,
    clientVersion: app.getVersion(),
    program: () => {
      // like Claude's catalog, the first session (or the first look at the list) reads Codex
      void codexDiscovery.refresh();
      return resolveCodex();
    },
    onCapabilitiesChanged: () => codexDiscovery.invalidate(),
    prepareTurn: checkpointTurn,
    endTurn,
    settle: settleWorktree,
    diffs,
  });
  /** The open session `id` of window `owner`, whichever provider runs it (phase 5i.1). */
  const sessionTarget = (owner: number | undefined, id: string) =>
    claudeSessions.target(owner, id) ?? codexSessions.target(owner, id);
  const testRuns = createTestService({
    store: createTestSuiteStore(app.getPath('userData')),
    find: sessionTarget,
    confirm: confirmTestSuite,
    report: errors.report,
  });
  /** A turn of either provider, or a checkpoint being taken, keeps the worktree busy (5g.1). */
  const agentsBusy = (key?: string) =>
    claudeSessions.isWorktreeBusy(key) || codexSessions.isWorktreeBusy(key);
  /** What a turn waits for besides its own provider: the other one and the Git panel's writes. */
  const busyForClaude = (key: string) =>
    codexSessions.isWorktreeBusy(key) || gitService.isLocked(key);
  const busyForCodex = (key: string) =>
    claudeSessions.isWorktreeBusy(key) || gitService.isLocked(key);
  const owners = new Map<number, { emit: Emit; controller: AbortController; close(): void }>();
  let workspaceService: ReturnType<typeof createWorkspaceService> | undefined;
  let choosingFolder = false;

  const getWorkspaces = () =>
    (workspaceService ??= createWorkspaceService(
      join(app.getPath('userData'), 'workspaces.json'),
    ).catch((error: unknown) => {
      workspaceService = undefined;
      throw error;
    }));

  function windowOwner(id: number) {
    const existing = owners.get(id);
    if (existing) return existing;
    const contents = webContents.fromId(id);
    if (!contents || contents.isDestroyed()) return;
    const owner = {
      controller: new AbortController(),
      emit: createEventEmitter({
        targets: () => trustedReceivers(devServer, id),
        onFailure: reportFailure,
      }),
      close() {
        owner.controller.abort();
        owners.delete(id);
        terminals.closeOwner(id);
        gitService.clearOwner(id);
        projects.closeOwner(id);
        docker.closeOwner(id);
        testRuns.closeOwner(id);
        void claudeSessions.closeOwner(id).catch(() => {
          errors.logger.error('main', 'claude-window-close-failed');
        });
        void codexSessions.closeOwner(id).catch(() => {
          errors.logger.error('main', 'codex-window-close-failed');
        });
        contents.off('did-start-navigation', onNavigation);
        contents.off('render-process-gone', owner.close);
        contents.off('destroyed', owner.close);
      },
    };
    function onNavigation(event: WebContentsDidStartNavigationEventParams): void {
      if (event.isMainFrame && !event.isSameDocument) owner.close();
    }
    contents.on('did-start-navigation', onNavigation);
    contents.once('render-process-gone', owner.close);
    contents.once('destroyed', owner.close);
    owners.set(id, owner);
    return owner;
  }

  const workspace: Handlers['workspace'] = {
    getState: async () => (await getWorkspaces()).state(),
    chooseFolder: async (_, { senderId }) => {
      const sender = senderId === undefined ? undefined : webContents.fromId(senderId);
      const win = sender && BrowserWindow.fromWebContents(sender);
      if (!win || choosingFolder) return null;
      choosingFolder = true;
      try {
        const selection = await dialog.showOpenDialog(win, {
          title: 'Open workspace',
          properties: ['openDirectory'],
        });
        const directory = selection.filePaths[0];
        if (selection.canceled || !directory) return null;
        const state = await (await getWorkspaces()).openSelectedFolder(directory);
        if (!state) throw new Error('Selected workspace is unavailable');
        return state;
      } finally {
        choosingFolder = false;
      }
    },
    selectRecent: async ({ id }) => (await getWorkspaces()).selectRecent(id),
    openFile: async ({ workspaceId, path, source }) => {
      const workspaces = await getWorkspaces();
      const root = await workspaces.activeRootFor(workspaceId);
      if (!root) return false;
      const candidate = source === 'problems' ? win32.resolve(projectRoot, path) : path;
      const file = await resolveWorkspaceFile(root, candidate);
      return file && workspaces.isActive(workspaceId) ? openInEditor(file) : false;
    },
    readSourceLocation: async ({ workspaceId, path, line }, { senderId }) => {
      if (senderId === undefined) return null;
      const owner = windowOwner(senderId);
      if (!owner) return null;
      const workspaces = await getWorkspaces();
      const root = await workspaces.activeRootFor(workspaceId);
      if (!root || owner.controller.signal.aborted) return null;
      const source = await readSourceLocation(root, path, line);
      return !owner.controller.signal.aborted && workspaces.isActive(workspaceId) ? source : null;
    },
  };

  let enablingActions = false;
  const statsCalls = new Map<number, number>();
  let activeStats = 0;
  let activeExplanation:
    | { senderId: number; requestId: string; controller: AbortController; signal: AbortSignal }
    | undefined;
  const infra: Handlers['infra'] = {
    snapshot: () => e2eMachineSnapshot() ?? machineSnapshot(),
    dockerContainers: (_request, { senderId }) =>
      senderId !== undefined && windowOwner(senderId)
        ? docker.containers(senderId)
        : Promise.resolve({ status: 'unavailable' as const }),
    dockerStats: async ({ id }, { senderId }) => {
      if (senderId === undefined || activeStats >= 16) return null;
      const owner = windowOwner(senderId);
      const pending = statsCalls.get(senderId) ?? 0;
      if (!owner || pending >= 4) return null;
      statsCalls.set(senderId, pending + 1);
      activeStats += 1;
      try {
        const signal = AbortSignal.any([owner.controller.signal, AbortSignal.timeout(4_000)]);
        return await readDockerStats(dockerPipe, id, signal);
      } catch {
        return null;
      } finally {
        activeStats -= 1;
        const remaining = (statsCalls.get(senderId) ?? 1) - 1;
        if (remaining) statsCalls.set(senderId, remaining);
        else statsCalls.delete(senderId);
      }
    },
    dockerAction: (request, { senderId }) => {
      const owner = senderId === undefined ? undefined : windowOwner(senderId);
      return senderId !== undefined && owner
        ? docker.action(senderId, request, owner.controller.signal)
        : Promise.resolve('unavailable' as const);
    },
    dockerLogsSubscribe: async ({ id }, { senderId }) => {
      if (senderId === undefined) return 'unavailable';
      const owner = windowOwner(senderId);
      if (!owner) return 'unavailable';
      const result = await docker.subscribeLogs(senderId, id, (update) =>
        owner.emit(contract.infra.dockerLogs, update),
      );
      // the window closed or navigated while the stream was opening
      if (typeof result !== 'string' && owners.get(senderId) !== owner) {
        docker.unsubscribeLogs(senderId, result.subscription);
        return 'unavailable';
      }
      return result;
    },
    dockerLogsUnsubscribe: ({ subscription }, { senderId }) =>
      senderId !== undefined && docker.unsubscribeLogs(senderId, subscription),
    getSettings: () => infraSettings.get(),
    setSettings: async (settings, { senderId }) => {
      if (senderId === undefined) return false;
      const owner = windowOwner(senderId);
      if (!owner) return false;
      const confirmEnable = () => confirmEnableContainerActions(senderId, owner.controller.signal);
      if (!settings.allowContainerActions)
        return saveInfraSettings(infraSettings, settings, confirmEnable);
      // one consent dialog at a time; a second request to turn them on meanwhile is refused
      if (enablingActions) return false;
      enablingActions = true;
      try {
        return await saveInfraSettings(infraSettings, settings, confirmEnable);
      } finally {
        enablingActions = false;
      }
    },
    explainProjectError: async ({ requestId, workspaceId, error }, { senderId }) => {
      if (senderId === undefined) return 'unavailable';
      const owner = windowOwner(senderId);
      if (!owner) return 'unavailable';
      if (activeExplanation && !activeExplanation.signal.aborted) return 'busy';
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, owner.controller.signal]);
      const request = { senderId, requestId, controller, signal };
      // Register before awaiting workspace validation so an immediate cancellation is honored.
      activeExplanation = request;
      try {
        const workspaces = await getWorkspaces();
        const root = await workspaces.activeRootFor(workspaceId);
        if (signal.aborted) return 'cancelled';
        if (!root) return 'unavailable';
        return await explainError(error, signal, () => workspaces.isActive(workspaceId));
      } finally {
        if (activeExplanation === request) activeExplanation = undefined;
      }
    },
    cancelProjectErrorExplanation: ({ requestId }, { senderId }) => {
      const request = activeExplanation;
      if (!request || request.senderId !== senderId || request.requestId !== requestId)
        return false;
      request.controller.abort();
      return true;
    },
  };

  const terminal: Handlers['terminal'] = {
    start: async (request, { senderId }) => {
      if (senderId === undefined) return 'workspace-unavailable';
      const owner = windowOwner(senderId);
      if (!owner) return 'workspace-unavailable';
      const [workspaces, shell] = await Promise.all([getWorkspaces(), resolveShell(request.shell)]);
      if (!shell) return 'shell-unavailable';
      const cwd = await workspaces.activeRootFor(request.workspaceId);
      if (!cwd || owners.get(senderId) !== owner) return 'workspace-unavailable';
      return terminals.start(
        senderId,
        request,
        cwd,
        shell,
        (update) => owner.emit(contract.terminal.updated, update),
        (found, at) => {
          claudeSessions.reportErrors(senderId, request.workspaceId, found, at);
          codexSessions.reportErrors(senderId, request.workspaceId, found, at);
        },
      );
    },
    write: async ({ id, data }, { senderId }) =>
      terminals.write(senderId, id, data, (await getWorkspaces()).isActive),
    resize: ({ id, ...size }, { senderId }) => terminals.resize(senderId, id, size),
    close: ({ id }, { senderId }) => terminals.close(senderId, id),
  };

  const claude: Handlers['claude'] = {
    start: async (request, { senderId }) => {
      if (senderId === undefined) return 'workspace-unavailable';
      const owner = windowOwner(senderId);
      if (!owner) return 'workspace-unavailable';
      const cwd = await (await getWorkspaces()).activeRootFor(request.workspaceId);
      if (!cwd || owners.get(senderId) !== owner || updates.getStatus().phase === 'installing')
        return 'workspace-unavailable';
      return claudeSessions.start(senderId, request, cwd, (update) =>
        owner.emit(contract.claude.updated, update),
      );
    },
    send: ({ id, text }, { senderId }) => claudeSessions.send(senderId, id, text, busyForClaude),
    respond: (request, { senderId }) => claudeSessions.respond(senderId, request),
    configure: (request, { senderId }) => claudeSessions.configure(senderId, request),
    listHistory: async ({ workspaceId }, { senderId }) => {
      const workspaces = await getWorkspaces();
      if (senderId === undefined || !windowOwner(senderId) || !workspaces.isActive(workspaceId))
        return [];
      return claudeSessions.listHistory(workspaceId);
    },
    readHistory: async ({ workspaceId, historyId }, { senderId }) => {
      const workspaces = await getWorkspaces();
      if (senderId === undefined || !windowOwner(senderId) || !workspaces.isActive(workspaceId))
        return null;
      return claudeSessions.readHistory(workspaceId, historyId);
    },
    interrupt: ({ id }, { senderId }) => claudeSessions.interrupt(senderId, id),
    close: ({ id }, { senderId }) => claudeSessions.close(senderId, id),
  };

  const codex: Handlers['codex'] = {
    start: async (request, { senderId }) => {
      if (senderId === undefined) return 'workspace-unavailable';
      const owner = windowOwner(senderId);
      if (!owner) return 'workspace-unavailable';
      const cwd = await (await getWorkspaces()).activeRootFor(request.workspaceId);
      if (!cwd || owners.get(senderId) !== owner || updates.getStatus().phase === 'installing')
        return 'workspace-unavailable';
      return codexSessions.start(senderId, request, cwd, (update) =>
        owner.emit(contract.codex.updated, update),
      );
    },
    send: ({ id, text }, { senderId }) => codexSessions.send(senderId, id, text, busyForCodex),
    respond: (request, { senderId }) => codexSessions.respond(senderId, request),
    configure: (request, { senderId }) => codexSessions.configure(senderId, request),
    listHistory: async ({ workspaceId }, { senderId }) => {
      const workspaces = await getWorkspaces();
      if (senderId === undefined || !windowOwner(senderId) || !workspaces.isActive(workspaceId))
        return [];
      return codexSessions.listHistory(workspaceId);
    },
    readHistory: async ({ workspaceId, historyId }, { senderId }) => {
      const workspaces = await getWorkspaces();
      if (senderId === undefined || !windowOwner(senderId) || !workspaces.isActive(workspaceId))
        return null;
      return codexSessions.readHistory(workspaceId, historyId);
    },
    interrupt: ({ id }, { senderId }) => codexSessions.interrupt(senderId, id),
    close: ({ id }, { senderId }) => codexSessions.close(senderId, id),
  };

  const agents: Handlers['agents'] = {
    getPreferences: () => agentPreferences.get(),
    setPreferences: (preferences, { senderId }) =>
      senderId !== undefined && windowOwner(senderId)
        ? agentPreferences.set(preferences)
        : Promise.resolve(false),
  };

  async function gitContext(workspaceId: string, senderId?: number) {
    if (senderId === undefined) return null;
    const owner = windowOwner(senderId);
    if (!owner) return null;
    const workspaces = await getWorkspaces();
    const root = await workspaces.activeRootFor(workspaceId);
    const active = () => owners.get(senderId) === owner && workspaces.isActive(workspaceId);
    // the fork point of a turn that just ended holds the worktree for a moment (5i.3): the Git
    // panel waits for it instead of answering `busy` right after "Turn completed"
    if (root) await settleWorktree(worktreeKey(root));
    return root && active()
      ? {
          root,
          workspaceId,
          owner: senderId,
          active,
          busy: () => agentsBusy(worktreeKey(root)),
        }
      : null;
  }

  const unavailable = { ok: false, error: 'workspace-unavailable' } as const;
  const git: Handlers['git'] = {
    worktreeBusy: async ({ workspaceId }, { senderId }) => {
      if (!agentsBusy()) return false;
      const ctx = await gitContext(workspaceId, senderId);
      if (!ctx) return false;
      const { key } = await describeWorktree(ctx.root);
      return ctx.active() && agentsBusy(key);
    },
    status: async ({ workspaceId }, { senderId }) => {
      const ctx = await gitContext(workspaceId, senderId);
      return ctx ? gitService.status(ctx) : unavailable;
    },
    diff: async ({ workspaceId, target }, { senderId }) => {
      const ctx = await gitContext(workspaceId, senderId);
      return ctx ? gitService.diff(ctx, target) : unavailable;
    },
    stage: async ({ workspaceId, path, staged }, { senderId }) => {
      const ctx = await gitContext(workspaceId, senderId);
      return ctx ? gitService.stage(ctx, path, staged) : unavailable;
    },
    commit: async ({ workspaceId, message }, { senderId }) => {
      const ctx = await gitContext(workspaceId, senderId);
      return ctx ? gitService.commit(ctx, message) : unavailable;
    },
    preview: async ({ workspaceId, id, path }, { senderId }) => {
      const ctx = await gitContext(workspaceId, senderId);
      return ctx ? gitService.preview(ctx, id, path) : unavailable;
    },
    restore: async ({ workspaceId, token }, { senderId }) => {
      const ctx = await gitContext(workspaceId, senderId);
      return ctx ? gitService.restore(ctx, token) : unavailable;
    },
    /**
     * A file of an agent session (phase 5i.1): from the baseline of its turn that wrote it, in the
     * session's own worktree, with whether the change is that session's alone.
     */
    sessionDiff: async ({ id, path }, { senderId }) => {
      const target = sessionTarget(senderId, id);
      if (!target) return { ok: false, error: 'closed' };
      const found = diffs.lookup(target.key, path);
      if (!found) return { ok: false, error: 'closed' };
      if (!found.ok) return found;
      if (!(await target.verify())) return { ok: false, error: 'workspace-unavailable' };
      const stillOpen = () => sessionTarget(senderId, id)?.key === target.key;
      try {
        const patch = await gitService.turnDiff(
          found.root,
          found.workspaceId,
          found.baseline,
          path,
          stillOpen,
        );
        return { ok: true, value: { patch, attributable: found.attributable } };
      } catch (error) {
        return { ok: false, error: error instanceof GitFailure ? error.reason : 'failed' };
      }
    },
  };

  const tests: Handlers['tests'] = {
    list: ({ id }, { senderId }) =>
      senderId === undefined ? { ok: false, error: 'closed' } : testRuns.list(senderId, id),
    confirm: ({ id, suite }, { senderId }) =>
      senderId === undefined ? 'closed' : testRuns.confirm(senderId, id, suite),
    start: ({ id, suite, file }, { senderId }) =>
      senderId === undefined
        ? { ok: false, error: 'closed' }
        : testRuns.start(senderId, id, suite, file),
    cancel: ({ id }, { senderId }) => senderId !== undefined && testRuns.cancel(senderId, id),
  };

  const forks = createForkService({
    histories: { claude: claudeSessions, codex: codexSessions },
    git: gitService,
    addWorkspace: async (root) => (await getWorkspaces()).addCreatedFolder(root),
    confirm: confirmFork,
  });
  /** The active workspace of the asking window, and whether it still is (phase 5i.3). */
  async function forkContext(workspaceId: string, senderId?: number) {
    if (senderId === undefined) return null;
    const owner = windowOwner(senderId);
    if (!owner) return null;
    const workspaces = await getWorkspaces();
    const root = await workspaces.activeRootFor(workspaceId);
    const active = () => owners.get(senderId) === owner && workspaces.isActive(workspaceId);
    return root && active() ? { root, active, owner: senderId } : null;
  }
  const fork: Handlers['fork'] = {
    create: async (request, { senderId }) => {
      const ctx = await forkContext(request.workspaceId, senderId);
      if (!ctx) return { ok: false, error: 'workspace-unavailable' };
      return forks.create(ctx.owner, request, ctx.root, ctx.active);
    },
    context: async (request, { senderId }) => {
      const ctx = await forkContext(request.workspaceId, senderId);
      if (!ctx) return { ok: false, error: 'workspace-unavailable' };
      return forks.context(request, ctx.root);
    },
  };

  const project: Handlers['project'] = {
    open: async ({ workspaceId }, { senderId }) => {
      if (senderId === undefined) return unavailable;
      const owner = windowOwner(senderId);
      if (!owner) return unavailable;
      const workspaces = await getWorkspaces();
      const root = await workspaces.activeRootFor(workspaceId);
      if (!root || owners.get(senderId) !== owner) return unavailable;
      return projects.open(
        senderId,
        workspaceId,
        root,
        (update) => owner.emit(contract.project.updated, update),
        () => owners.get(senderId) === owner && workspaces.isActive(workspaceId),
      );
    },
  };

  const capabilities: Handlers['capabilities'] = {
    list: () => {
      // the list answers at once; a read of the CLI, when due, arrives as `capabilities:changed`
      void claudeDiscovery.refresh();
      void codexDiscovery.refresh();
      return capabilityService.list();
    },
    markSeen: ({ agent, revision }) => capabilityService.markSeen(agent, revision),
  };

  const disposeHandlers = registerIpcHandlers(
    ipcMain,
    makeHandlers(
      errors,
      updates,
      workspace,
      terminal,
      claude,
      codex,
      agents,
      capabilities,
      git,
      tests,
      fork,
      project,
      infra,
    ),
    {
      isTrustedSender: makeSenderCheck(devServer),
      onFailure: reportFailure,
    },
  );

  const emit: Emit = createEventEmitter({
    targets: () => trustedReceivers(devServer),
    onFailure: reportFailure,
  });

  const errorsChanged = coalesce(ERRORS_CHANGED_DELAY_MS, () =>
    emit(contract.errors.changed, { revision: errors.store.revision }),
  );
  const stopErrors = errors.store.onChange(errorsChanged.trigger);
  updates.start();

  // Await both providers even if one fails. The update IPC stays available to report failures.
  async function closeAgentSessions(): Promise<void> {
    const results = await Promise.allSettled([claudeSessions.closeAll(), codexSessions.closeAll()]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  return () => {
    updates.dispose();
    testRuns.closeAll();
    claudeSessions.terminateAll();
    codexSessions.terminateAll();
    projects.dispose();
    docker.dispose();
    for (const owner of owners.values()) owner.close();
    stopErrors();
    errorsChanged.cancel();
    capabilityChanged.cancel();
    disposeHandlers();
    return Promise.all([
      closeAgentSessions(),
      claudeDiscovery.close(),
      codexDiscovery.close(),
    ]).then(() => undefined);
  };
}
