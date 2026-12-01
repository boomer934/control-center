import { useEffect, useState } from 'react';
import type { InfraSettings as Settings } from '@control-center/ipc-contract';
import { Switch } from '../ui/primitives';

/**
 * Settings › Infra (phase 6.0): whether the app may start, stop and restart Docker containers.
 * Off by default; the main still asks in a native dialog before every action.
 */
export function InfraSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let alive = true;
    void window.api.infra.getSettings().then(
      (value) => alive && setSettings(value),
      () => {
        if (!alive) return;
        setSettings({ allowContainerActions: false });
        setNotice('Could not load the infrastructure settings.');
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const change = (allowContainerActions: boolean) => {
    const previous = settings;
    setNotice('');
    setSettings({ allowContainerActions });
    void window.api.infra.setSettings({ allowContainerActions }).then(
      (saved) => {
        if (saved) return;
        setSettings(previous);
        setNotice('Could not save the setting. Try again.');
      },
      () => {
        setSettings(previous);
        setNotice('Could not save the setting. Try again.');
      },
    );
  };

  return (
    <section className="settings-section" aria-labelledby="settings-infra">
      <h2 id="settings-infra">Infra</h2>
      <div className="check-row">
        <div className="tx">
          <b>Allow container actions</b>
          <span>
            {settings
              ? 'Start, stop and restart Docker containers from the app. Each action asks for confirmation first.'
              : 'Loading infrastructure settings…'}
          </span>
        </div>
        {settings && (
          <Switch
            label="Allow container actions"
            checked={settings.allowContainerActions}
            onChange={change}
          />
        )}
      </div>
      {notice && (
        <p className="shell-error" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
