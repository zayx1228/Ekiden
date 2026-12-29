// App-specific API behind OpenCode Desktop's contextBridge pattern (MIT).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron's sandboxed preload uses CommonJS.
const { contextBridge, ipcRenderer, webUtils } = require("electron");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Bundled into this isolated preload.
const { presentDecision } = require("../src/desktop/decision.ts");

const inScenario = process.argv.includes("--ekiden-acceptance");
if (inScenario && process.platform === "win32") {
  globalThis.addEventListener(
    "DOMContentLoaded",
    () => {
      globalThis.document.documentElement.classList.add("windows-scenario");
    },
    { once: true },
  );
}

// Never expose the response channel, request ID, or file deletion decision
// to page scripts. A synthetic click must not authorize a move to the trash.
let checkClose;
ipcRenderer.on("desktop:decision", async (_event, id, request) => {
  const controller = new AbortController();
  const cancel = (_event, token) => {
    if (token === id) controller.abort();
  };
  ipcRenderer.on("desktop:cancel-decision", cancel);
  let approved = false;
  try {
    approved =
      request === "close"
        ? await checkClose?.()
        : await presentDecision(request, { trusted: true, signal: controller.signal });
  } catch {
    // Missing UI or a failed renderer must leave the original operation blocked.
  } finally {
    ipcRenderer.removeListener("desktop:cancel-decision", cancel);
    ipcRenderer.send(
      "desktop:decision-result",
      id,
      approved === true && !controller.signal.aborted,
    );
  }
});

// Only the browser can provide a trusted drop of OS files. Do not expose an
// IPC method accepting absolute paths to the web page.
let receiveDrop;
globalThis.addEventListener(
  "drop",
  async (event) => {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    if (
      !event.isTrusted ||
      !receiveDrop ||
      globalThis.document.querySelector("dialog[open]:not(#light-dialog)") ||
      globalThis.document.getElementById("light-dialog")?.dataset.busy === "true"
    )
      return;
    try {
      const paths = Array.from(event.dataTransfer.files, (file) => webUtils.getPathForFile(file));
      receiveDrop({ pending: true });
      receiveDrop({ files: await ipcRenderer.invoke("desktop:drop-light-files", paths) });
    } catch (error) {
      receiveDrop({ error: error.message });
    }
  },
  true,
);

contextBridge.exposeInMainWorld("ekiden", {
  onCloseRequest: (listener) => {
    checkClose = listener;
  },
  lightSetup: (refresh) => ipcRenderer.invoke("desktop:light-setup", refresh),
  pickLightFiles: () => ipcRenderer.invoke("desktop:pick-light-files"),
  chooseLightDestination: () => ipcRenderer.invoke("desktop:choose-light-destination"),
  onLightDrop: (listener) => {
    receiveDrop = listener;
  },
  removeLightFile: (id) => ipcRenderer.invoke("desktop:remove-light-file", id),
  clearLightFiles: () => ipcRenderer.invoke("desktop:clear-light-files"),
  startLight: (input) => ipcRenderer.invoke("desktop:start-light", input),
  approveTrial: (id) => ipcRenderer.invoke("desktop:approve-trial", id),
  prepareTeam: () => ipcRenderer.invoke("desktop:prepare-team"),
  listTeams: () => ipcRenderer.invoke("desktop:list-teams"),
  editTeam: (input) => ipcRenderer.invoke("desktop:edit-team", input),
  teamCatalog: (input) => ipcRenderer.invoke("desktop:team-catalog", input),
  steerTask: (input) => ipcRenderer.invoke("desktop:steer-task", input),
  interveneCruise: (input) => ipcRenderer.invoke("desktop:intervene-cruise", input),
  changeCruiseNote: (input) => ipcRenderer.invoke("desktop:change-cruise-note", input),
  relayPreview: (input) => ipcRenderer.invoke("desktop:relay-preview", input),
  cruiseEvidence: (input) => ipcRenderer.invoke("desktop:cruise-evidence", input),
  deliveryWindow: (input) => ipcRenderer.invoke("desktop:delivery-window", input),
  exportDelivery: (input) => ipcRenderer.invoke("desktop:export-delivery", input),
  protectionSettings: (followUp) => ipcRenderer.invoke("desktop:protection-settings", followUp),
  updateProtection: (input) => ipcRenderer.invoke("desktop:update-protection", input),
  agentProfiles: (input) => ipcRenderer.invoke("desktop:agent-profiles", input),
  resultFeedback: (input) => ipcRenderer.invoke("desktop:result-feedback", input),
  toolSuggestion: (input) => ipcRenderer.invoke("desktop:tool-suggestion", input),
  editPersonalTool: (input) => ipcRenderer.invoke("desktop:edit-personal-tool", input),
  personalTools: (input) => ipcRenderer.invoke("desktop:personal-tools", input),
  toolLocation: (input) => ipcRenderer.invoke("desktop:tool-location", input),
  undoChoices: (input) => ipcRenderer.invoke("desktop:undo-choices", input),
  previewUndo: (input) => ipcRenderer.invoke("desktop:preview-undo", input),
  acceptUndo: (input) => ipcRenderer.invoke("desktop:accept-undo", input),
  scenarios: () => ipcRenderer.invoke("desktop:scenarios"),
  onScenariosChanged: (listener) => {
    const receive = (_event, automatic) => listener(automatic);
    ipcRenderer.on("desktop:scenarios-changed", receive);
    return () => ipcRenderer.removeListener("desktop:scenarios-changed", receive);
  },
  scenario: (input) => ipcRenderer.invoke("desktop:scenario", input),
  changeScenario: (input) => ipcRenderer.invoke("desktop:change-scenario", input),
  scenarioSession: () => ipcRenderer.invoke("desktop:scenario-session"),
  scenarioCapture: (input) => ipcRenderer.invoke("desktop:scenario-capture", input),
  scenarioDone: () => ipcRenderer.invoke("desktop:scenario-done"),
  dataStamp: (input) => ipcRenderer.invoke("desktop:data-stamp", input),
  linkedData: (input) => ipcRenderer.invoke("desktop:linked-data", input),
  resultFiles: (input) => ipcRenderer.invoke("desktop:result-files", input),
  cruiseBrief: (input) => ipcRenderer.invoke("desktop:cruise-brief", input),
  inScenario,
  isMac: process.platform === "darwin",
  snapshot: () => ipcRenderer.invoke("desktop:snapshot"),
  buildInfo: () => ipcRenderer.invoke("desktop:build-info"),
  checkUpdate: () => ipcRenderer.invoke("desktop:check-update"),
  dataOverview: () => ipcRenderer.invoke("desktop:data-overview"),
  diagnostics: () => ipcRenderer.invoke("desktop:diagnostics"),
  openResource: (name) => ipcRenderer.invoke("desktop:open-resource", name),
  preferences: () => ipcRenderer.invoke("desktop:preferences"),
  updatePreferences: (patch) => ipcRenderer.invoke("desktop:update-preferences", patch),
  onPreferences: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on("desktop:preferences-changed", receive);
    return () => ipcRenderer.removeListener("desktop:preferences-changed", receive);
  },
  changeProject: (input) => ipcRenderer.invoke("desktop:change-project", input),
  skills: (input) => ipcRenderer.invoke("desktop:skills", input),
  skillSummary: (input) => ipcRenderer.invoke("desktop:skill-summary", input),
  previewSkill: (input) => ipcRenderer.invoke("desktop:preview-skill", input),
  importSkill: () => ipcRenderer.invoke("desktop:import-skill"),
  onSkillsChanged: (listener) => {
    const receive = () => listener();
    ipcRenderer.on("desktop:skills-changed", receive);
    return () => ipcRenderer.removeListener("desktop:skills-changed", receive);
  },
  chooseWorkspace: () => ipcRenderer.invoke("desktop:workspace"),
  createProject: (name) => ipcRenderer.invoke("desktop:create-project", name),
  navigate: (input) => ipcRenderer.invoke("desktop:navigate", input),
  findMessages: (input) => ipcRenderer.invoke("desktop:find-messages", input),
  earlierTurns: (input) => ipcRenderer.invoke("desktop:earlier-turns", input),
  forkChat: (input) => ipcRenderer.invoke("desktop:fork-chat", input),
  changeChat: (input) => ipcRenderer.invoke("desktop:change-chat", input),
  reviewChanges: (id) => ipcRenderer.invoke("desktop:review-changes", id),
  sessionPatch: (input) => ipcRenderer.invoke("desktop:session-patch", input),
  integrate: (input) => ipcRenderer.invoke("desktop:integrate", input),
  onNavigate: (listener) => {
    const receive = (_event, navigation) => listener(navigation);
    ipcRenderer.on("desktop:navigate", receive);
    return () => ipcRenderer.removeListener("desktop:navigate", receive);
  },
  quotas: (root) => ipcRenderer.invoke("desktop:quotas", { root }),
  loginAgent: (agent, root) => ipcRenderer.invoke("desktop:login-agent", { root, payload: agent }),
  changeAccount: (action, root) =>
    ipcRenderer.invoke("desktop:change-account", { root, payload: action }),
  cancelAgentLogin: (agent) => ipcRenderer.invoke("desktop:cancel-agent-login", agent),
  onLoginCode: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on("desktop:login-code", receive);
    return () => ipcRenderer.removeListener("desktop:login-code", receive);
  },
  prepareCruise: (selection) => ipcRenderer.invoke("desktop:prepare-cruise", selection),
  cruiseCatalog: (input) => ipcRenderer.invoke("desktop:cruise-catalog", input),
  startCruise: (input) => ipcRenderer.invoke("desktop:start-cruise", input),
  resumeCruise: (input) => ipcRenderer.invoke("desktop:resume-cruise", input),
  cruises: (input) => ipcRenderer.invoke("desktop:cruises", input),
  cruiseHistory: (input) => ipcRenderer.invoke("desktop:cruise-history", input),
  saveModelDefaults: (input) => ipcRenderer.invoke("desktop:model-defaults", input),
  task: (id) => ipcRenderer.invoke("desktop:task", id),
  start: (input) => ipcRenderer.invoke("desktop:start", input),
  cancel: (id) => ipcRenderer.invoke("desktop:cancel", id),
  decideCommand: (input) => ipcRenderer.invoke("desktop:decide-command", input),
  resume: (id) => ipcRenderer.invoke("desktop:resume", id),
  acknowledge: (id) => ipcRenderer.invoke("desktop:acknowledge", id),
  onRunEvent: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on("desktop:run-event", receive);
    return () => ipcRenderer.removeListener("desktop:run-event", receive);
  },
  files: (path, root) => ipcRenderer.invoke("desktop:files", { path, root }),
  fileIndex: (root) => ipcRenderer.invoke("desktop:file-index", root),
  preview: (path, root, maxBytes) =>
    ipcRenderer.invoke("desktop:preview", { path, root, maxBytes }),
  explorerMenu: (input) => ipcRenderer.invoke("desktop:explorer-menu", input),
  compareExplorer: (input) => ipcRenderer.invoke("desktop:explorer-compare", input),
  editExplorer: (input) => ipcRenderer.invoke("desktop:explorer-edit", input),
  revealEntry: (input) => ipcRenderer.invoke("desktop:explorer-reveal", input),
  absolutePath: (input) => ipcRenderer.invoke("desktop:explorer-path", input),
  cruiseArtifact: (input) => ipcRenderer.invoke("desktop:cruise-artifact", input),
  captureClip: (input) => ipcRenderer.invoke("desktop:capture-clip", input),
  saveFile: (input) => ipcRenderer.invoke("desktop:save-file", input),
  git: (root, options) => ipcRenderer.invoke("desktop:git", { root, options }),
  gitFiles: (root, range) => ipcRenderer.invoke("desktop:git-files", { root, range }),
  gitPatch: (root, query) => ipcRenderer.invoke("desktop:git-patch", { root, query }),
  switchBranch: (input) => ipcRenderer.invoke("desktop:switch-branch", input),
  commit: (id, root) => ipcRenderer.invoke("desktop:commit", { id, root }),
  diff: (path, root) => ipcRenderer.invoke("desktop:diff", { path, root }),
  setStaged: (input) => ipcRenderer.invoke("desktop:stage", input),
  createCommit: (input) => ipcRenderer.invoke("desktop:create-commit", input),
  startTerminal: (size, root, directory) =>
    ipcRenderer.invoke("desktop:terminal-start", { size, root, directory }),
  stopTerminal: (id) => ipcRenderer.invoke("desktop:terminal-stop", id),
  terminalInput: (id, data) => ipcRenderer.send("desktop:terminal-input", { id, data }),
  resizeTerminal: (id, cols, rows) =>
    ipcRenderer.send("desktop:terminal-resize", { id, cols, rows }),
  acknowledgeTerminal: (id, size) => ipcRenderer.send("desktop:terminal-ack", { id, size }),
  onTerminal: (listener) => {
    const receive = (_event, value) => listener(value);
    ipcRenderer.on("desktop:terminal-event", receive);
    return () => ipcRenderer.removeListener("desktop:terminal-event", receive);
  },
  copy: (text) => ipcRenderer.invoke("desktop:copy", text),
});
