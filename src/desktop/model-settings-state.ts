import type { ModelSettings } from "../config.js";
import { cloneModelSettings } from "./composer-toolbar.js";

export interface ModelSettingsCommit {
  root: string;
  settings: ModelSettings;
  projectDefault: boolean;
}

/** Dialog session state for the model settings form. Edits stay in this
 * session and are only handed back on commit; cancelling or closing discards
 * them so the already effective settings are unchanged. */
export class ModelSettingsEdit {
  private state: { root: string; edited: ModelSettings; projectDefault: boolean } | undefined;

  open(root: string, settings: ModelSettings): ModelSettings {
    this.state = {
      root,
      edited: cloneModelSettings(settings),
      projectDefault: false,
    };
    return cloneModelSettings(settings);
  }

  edit(values: ModelSettings): void {
    if (this.state) this.state.edited = cloneModelSettings(values);
  }

  setProjectDefault(value: boolean): void {
    if (this.state) this.state.projectDefault = value;
  }

  get projectDefault(): boolean {
    return this.state?.projectDefault ?? false;
  }

  values(): ModelSettings | undefined {
    return this.state && cloneModelSettings(this.state.edited);
  }

  /** Dismiss the dialog without applying or persisting any edit. */
  cancel(): void {
    this.state = undefined;
  }

  /** Return a detached commit for the caller to apply or persist. The session
   * remains active so a failed save can be retried; callers close it on success. */
  commit(values?: ModelSettings): ModelSettingsCommit | undefined {
    if (!this.state) return undefined;
    if (values) this.state.edited = cloneModelSettings(values);
    return {
      root: this.state.root,
      settings: cloneModelSettings(this.state.edited),
      projectDefault: this.state.projectDefault,
    };
  }

  get active(): boolean {
    return this.state !== undefined;
  }
}
