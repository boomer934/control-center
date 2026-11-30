{
  "targets": [
    {
      "target_name": "job_object",
      "sources": ["native/job_object.c"],
      "defines": ["NAPI_VERSION=8", "UNICODE", "_UNICODE", "WIN32_LEAN_AND_MEAN"],
      "configurations": {
        "Release": {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "WarningLevel": "4",
              "WarnAsError": "true",
              "AdditionalOptions": ["/sdl", "/guard:cf"],
              "AdditionalOptions/": [["exclude", "^-flto"]]
            },
            "VCLinkerTool": {
              "AdditionalOptions": ["/guard:cf", "/DYNAMICBASE", "/NXCOMPAT"],
              "AdditionalOptions/": [["exclude", "^-flto"], ["exclude", "^/opt:lldltojobs"]]
            }
          }
        }
      }
    }
  ]
}
