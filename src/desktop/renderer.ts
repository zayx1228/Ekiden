/// <reference lib="dom" />

import { setLanguage, t } from "../i18n.js";
import { CHANNEL_MESSAGE_LIMIT } from "../cruise-task.js";
import { confirmAction } from "./sheet.js";
import { presentDecision } from "./decision.js";
import { bindShell } from "./language.js";
import { installValidation } from "./validation.js";
import type { Preferences } from "../preferences.js";
import type { DesktopApi, DesktopSnapshot, ProjectChats, RunDetail } from "./contracts.js";
import type { ChatHead, ChatChange } from "../store.js";
import { element, installIcons, trackFocusInput } from "./elements.js";
import { chatTitle, errorMessage, folderName } from "./ui-text.js";
import { mountQuota } from "./quota-view.js";
import { mountLight } from "./light-view.js";
import { mountLightResults } from "./light-results.js";
import { mountChatTeam } from "./chat-team.js";
import { mountPrediction } from "./composer-prediction.js";
import { mountComposerReferences } from "./composer-references.js";
import {
  mountAssignment,
  mountReminders,
  mountTaskModes,
  type TaskIntent,
} from "./task-actions.js";
import { cruiseIntent, type CruiseSeed } from "./relay-compose.js";
import { mountComposeContext } from "./compose-context.js";
import { showProfiles } from "./profile-view.js";
import { resultActions } from "./result-actions.js";
import { runScenario } from "./scenario-steps.js";
import { mountCruiseLive } from "./cruise-live-view.js";
import { mountTranscript } from "./transcript.js";
import { currentChatPlan, plannerNotice, steerTarget } from "./chat-plan.js";
import type { ModelSettings } from "../config.js";
import {
  ChatReadingTracker,
  DetailLoadGuard,
  contentSignature,
  jumpButtonVisible,
  readingKey,
  type ScrollMetrics,
} from "./chat-reading.js";
import { ChatStreams, liveOutputText } from "./chat-stream.js";
import { DraftWriteQueue } from "./draft-lifecycle.js";
import { ComposerSendController, applySendFeedback, sendFailureMessage } from "./composer-send.js";
import { flushComposerDraft, type DraftFlushOptions } from "./draft-flush.js";
import { performSend, sendWorkspaceKey, type SendFlowRuntime } from "./send-flow.js";
import { chatPanelLayout, isGoalDraft, newDraftId, sessionBranch } from "./new-chat-layout.js";
import { placePopover, popoverWidth } from "./popover-placement.js";
import { previewChatCopy } from "./chat-copy.js";
import { createChatMenu, createSidebar, mountRailTooltips } from "./sidebar.js";
import { sidebarDraftMarkers } from "./navigation-model.js";
import {
  ComposerFocusGate,
  PanelNavigation,
  historyAfterPanelRestore,
  panelRestoreTarget,
  type PanelContext,
} from "./panel-navigation.js";
import { mountTerminal } from "./terminal-view.js";
import { mountReviews } from "./review.js";
import { mountCruises } from "./cruises.js";
import { mountModelSettings } from "./model-settings.js";
import { mountRoutingFields } from "./routing-fields.js";
import { navigationIntent } from "./welcome.js";
import { mountWelcome } from "./welcome-view.js";
import { removeClipText } from "./selection-region.js";
import { draftClips } from "./annotation-view.js";
import { mountWorkbench } from "./workbench.js";
import {
  applyModelSettingsToDraft,
  applyRecommendation,
  blankDraft,
  cloneModelSettings,
  composerSelection,
  composerToolbarView,
  currentModels as resolveModelSettings,
  draftAgent,
  effectiveRoles,
  withDraftAgent,
  withRoleChoice,
  normalizePrimary,
  switchProjectDrafts,
  taskNote,
  taskText,
  type ComposerDraft,
} from "./composer-toolbar.js";
import { mountSearchHub } from "./search-hub.js";
import type { MessageMatch } from "../message-search.js";
import { messageWindow } from "../text-limits.js";
import { mountSettings } from "./settings-view.js";

declare global {
  interface Window {
    ekiden: DesktopApi;
  }
}

let desktop: DesktopSnapshot = {
  workspace: null,
  coordinator: null,
  agents: [],
  runs: [],
  projects: [],
};
const api = window.ekiden;
const { systemLocale, ...initialPreferences } = await api.preferences();
let preferences: Preferences = initialPreferences;
setLanguage(preferences.language, systemLocale);
const localizeShell = bindShell(document, api.isMac);
localizeShell();
trackFocusInput(document);
installValidation(document);
installIcons();
if (api.isMac) {
  document.documentElement.classList.add("mac");
  for (const key of document.querySelectorAll("kbd"))
    key.textContent = key.textContent.replace("Ctrl ", "⌘");
}
mountRailTooltips();
const terminal = mountTerminal(api);
const workbench = mountWorkbench(api, terminal.openDirectory, () => ({
  key: currentSendContextKey(),
  attach(clip, comment) {
    if (input.disabled || composerSend.isSending(selected))
      throw new Error(t("当前无法编辑这段对话。"));
    const before = drafts.get(selected)?.clips ?? [];
    if (before.length >= 4) throw new Error(t("每条消息最多添加四个选区。"));
    const insertion = clip.label + " · " + comment;
    const text = [input.value, insertion].filter(Boolean).join("\n");
    if (text.length > input.maxLength) throw new Error(t("消息已达到长度上限。"));
    input.value = text;
    saveDraft();
    drafts.get(selected)!.clips = [...before, { ...clip, insertion }];
    input.dispatchEvent(new Event("input"));
  },
}));
const openReviews = mountReviews(api, workbench, showSnapshot, selectChat);
window.addEventListener("beforeunload", (event) => {
  if (workbench.hasUnsavedFiles() || openReviews.hasEdits() || openReviews.isWriting())
    event.preventDefault();
});
api.onCloseRequest(async () => {
  const writing = () => workbench.isWriting() || openReviews.isWriting();
  if (writing()) {
    await presentDecision({
      title: t("操作还在进行中"),
      description: t("请等文件或 Git 操作完成后再关闭窗口。"),
      close: t("关闭"),
    });
    return false;
  }
  const unsaved = workbench.hasUnsavedFiles();
  const review = openReviews.hasEdits();
  if (!unsaved && !review) return true;
  const description = [
    unsaved && t("此窗口中未保存的文件改动会丢失。"),
    review && t("尚未合并的手动编辑和冲突选择会丢失。"),
  ]
    .filter(Boolean)
    .join("\n");
  return (
    (await confirmAction(t("放弃改动并关闭窗口？"), description, t("丢弃并关闭"), {
      cancel: t("继续编辑"),
      danger: true,
    })) && !writing()
  );
});
const cruisePanels = new PanelNavigation();
let unreadCruise: string | undefined;
const readReports = new Set<string>();
function markReportRead(runId: string) {
  readReports.add(runId);
  try {
    localStorage.setItem("ekiden.report." + runId, "read");
  } catch {
    /* memory-only session */
  }
  updateReportBadge();
}
function updateReportBadge() {
  let latest: ChatHead | undefined;
  for (const head of desktop.runs) {
    if (head.cruiseId && !head.archived && (!latest || head.order > latest.order)) latest = head;
  }
  if (latest && !readReports.has(latest.id)) {
    try {
      if (localStorage.getItem("ekiden.report." + latest.id)) readReports.add(latest.id);
    } catch {
      /* memory-only session */
    }
  }
  unreadCruise =
    latest &&
    latest.status !== "running" &&
    !readReports.has(latest.id) &&
    !desktop.runs.some((head) => head.cruising)
      ? latest.cruiseId
      : undefined;
  const button = element("view-cruises");
  const waiting = !!desktop.cruiseApproval;
  cruiseDialog.updateApproval(
    desktop.cruiseApproval,
    desktop.runs.find((h) => h.cruising)?.cruiseId,
  );
  button.classList.toggle("awaiting-command", waiting);
  button.classList.toggle("unread", waiting || !!unreadCruise);
  if (waiting) {
    button.dataset.railTitle = button.ariaLabel = t("巡航命令待授权");
    return;
  }
  button.dataset.railTitle = unreadCruise ? t("新巡航报告，点击查看") : t("自主巡航");
  button.ariaLabel = unreadCruise ? t("新的巡航报告") : t("自主巡航");
}
const cruiseDialog = mountCruises(api, {
  openProject: () => choose(),
  workspace: () => desktop.workspace,
  projects: () => desktop.projects,
  draft: cruiseDraft,
  onRead: markReportRead,
  onOpen: () => {
    const rail = element("rail-cruise");
    const status = element("view-cruises");
    const trigger =
      status.getClientRects().length && document.activeElement !== rail ? status : rail;
    cruisePanels.open(trigger, currentProjectRoot(), selected);
  },
  onClose: () => {
    const context = cruisePanels.close();
    restorePanelContext(context);
    if (
      context?.trigger === element("view-cruises") &&
      !element("view-cruises").getClientRects().length
    )
      element("rail-cruise").focus({ preventScroll: true });
  },
});
const openCruises = () =>
  cruiseDialog(
    desktop.cruiseApproval ?? desktop.runs.find((h) => h.cruising)?.cruiseId ?? unreadCruise,
  );
const reminders = mountReminders(openTask);
const assignment = mountAssignment();
function openCruiseFromDraft() {
  if (workbench.hasUnsavedFiles()) return notice(t("请先保存工作区中的文件再交给巡航。"));
  if (drafts.get(selected)?.clips?.length) return notice(t("请先移除选区，再把草稿交给巡航。"));
  if (drafts.get(selected)?.handoff && detail) return composeContext.fromReply(detail.id);
  cruiseDialog.create(cruiseDraft());
}
const taskModes = mountTaskModes(setIntent, openCruiseFromDraft);
element("review-changes").onclick = () => openReviews(desktop, selected);
element("removed-new").onclick = () => newChat();
element("view-cruises").onclick = element("rail-cruise").onclick = openCruises;
const startCruise = element<HTMLButtonElement>("start-cruise");
startCruise.onclick = openCruiseFromDraft;
element("draft-chat").onclick = useChat;

const input = element<HTMLTextAreaElement>("task");
const taskLimit = input.maxLength;
const placement = element<HTMLSelectElement>("placement");
const finalizing = new Set<string>();
const primary = element<HTMLSelectElement>("primary-agent");
const modelButton = element<HTMLButtonElement>("model-options");
const agentHint = element("agent-hint");
const summary = element("composer-summary");
const routingButton = element<HTMLButtonElement>("routing-button");
const options = element<HTMLElement>("routing-options");
const routingModels = element<HTMLButtonElement>("routing-models");
let routingOpen = false;
const send = element<HTMLButtonElement>("run-button");
const sendStatus = element("send-status");
const stop = element<HTMLButtonElement>("cancel");
const jumpEnd = element<HTMLButtonElement>("jump-end");
const scroll = element("chat-scroll");
const updateRoutingFields = mountRoutingFields({
  onRole(role, agent) {
    saveDraft();
    const draft = drafts.get(selected)!;
    draft.modelSettings = withRoleChoice(currentModels(), desktop.projectRoles, role, agent);
    updateComposer();
  },
  onPrimary(value) {
    const fromPicker = document.activeElement === element("routing-primary");
    primary.value = value;
    primary.dispatchEvent(new Event("change"));
    if (fromPicker && !element("routing-roles").hidden) element("routing-plan").focus();
  },
});
const chatTeam = mountChatTeam(api, {
  key: currentSendContextKey,
  get: () => drafts.get(selected)?.team,
  error: showError,
  reposition: positionRoutingOptions,
  set(team) {
    if (team) primary.value = "auto";
    saveDraft();
    const draft = drafts.get(selected)!;
    if (team) {
      draft.team = team;
      draft.primary = "auto";
      delete draft.implementer;
    } else delete draft.team;
    changeDraft();
    preferencesView.syncSkills();
  },
});
const composeContext = mountComposeContext(api, {
  context: () => ({
    key: currentSendContextKey(),
    turn: detail,
    desktop,
    current: drafts.get(selected)?.handoff,
    intent: drafts.get(selected)?.intent,
    reference: activeReference(),
    disabled:
      input.disabled ||
      composerSend.isSending(selected) ||
      detail?.status === "running" ||
      !!detail?.locked,
    team: drafts.get(selected)?.team,
    unsaved: workbench.hasUnsavedFiles(),
  }),
  closeRouting: () => settings(false),
  openCruise: cruiseDialog.create,
  implement: (text) => deliveryDraft(text, "plan"),
  editReference(body) {
    const draft = drafts.get(selected);
    if (!draft?.reference || draft.intent !== "deliver" || composerSend.isSending(selected)) return;
    if (body === undefined) delete draft.reference;
    else draft.reference = { ...draft.reference, body };
    changeDraft();
  },
  reviewer: () => effectiveRoles(currentModels(), desktop.projectRoles)?.review,
  onError: showError,
  apply(value) {
    if (value) primary.value = value.recipient;
    else if (drafts.get(selected)?.team) primary.value = "auto";
    saveDraft();
    const draft = drafts.get(selected)!;
    if (value) {
      draft.handoff = value;
      delete draft.intent;
    } else delete draft.handoff;
    changeDraft();
    preferencesView.syncSkills();
    input.focus();
  },
});
const taskLive = mountCruiseLive(
  element("task-live"),
  api,
  () => void readDetail().catch(showError),
  Date.now,
  api.steerTask,
);
const transcript = mountTranscript(
  api,
  showError,
  composeContext.fromReply,
  (id, title, trial, handoff) => resultActions(api, { id, title }, trial, undefined, handoff),
  { create: forkChat, openSource: selectChat, earlier: () => loadEarlierTurns() },
  {
    api,
    review: () => openReviews(desktop, selected),
    changed: () => void sync(),
    revise: (request, separate) => {
      if (separate) selectChat(newDraftId());
      deliveryDraft(request, separate ? "resume" : "revision");
    },
    pass: composeContext.pass,
  },
);
const quota = mountQuota(
  api,
  () => desktop,
  showError,
  cruiseDialog.updateQuota,
  () => openModelSettings.invalidate(),
  () => workbench.setQuota(false),
);
const banner = element("banner");
const search = mountSearchHub({
  snapshot: () => desktop,
  selected: () => selected,
  find: (query) => api.findMessages(query),
  openTask(project, run) {
    if (project.current) openTask(run);
    else openSidebarItem(project, run.conversationId, true);
  },
  openMessage(match) {
    selectChat(match.chat, true, false);
    if (selected !== match.chat) return;
    messageTarget = match;
    if (detail) void revealMessage().catch(showError);
  },
  renderSidebar: renderHistory,
  capture() {
    const sidebar = workbench.captureSidebarState();
    return () => workbench.restoreSidebarState(sidebar);
  },
  history: () => workbench.history(),
  composer: input,
  settings: (section) => preferencesView.open(section),
});
const routingAuto = document.querySelector<HTMLInputElement>("input[value='auto']")!;
const routingSolo = document.querySelector<HTMLInputElement>("input[value='solo']")!;
type Draft = ComposerDraft;
let drafts = new Map<string, Draft>();
/** Per-project draft preferences survive switching back without crossing projects. */
const projectDrafts = new Map<string, Map<string, Draft>>();
const composerFocus = new ComposerFocusGate();
/** The last composer text known to be in SQLite, per conversation or draft. */
const savedDrafts = new Map<string, string>();
const draftWrites = new DraftWriteQueue();
let draftTimer: number | undefined;
const streams = new ChatStreams();
const reading = new ChatReadingTracker();
const detailLoads = new DetailLoadGuard();
let selected = newDraftId(true);
function goalDraft() {
  return isGoalDraft(selected) && !drafts.get(selected)?.useChat;
}
let selectionVersion = 0;
let detail: RunDetail | undefined;
let historyExpanded = false;
let pending = false;
let syncing = false;
let history = [selected];
let historyIndex = 0;
let primaryIds = "";

const sendRuntime: SendFlowRuntime = {
  settings,
  saveDraft,
  draftTarget,
  get drafts() {
    return drafts;
  },
  savedDrafts,
  remapHistory: (origin, key) => {
    history = history.map((entry) => (entry === origin ? key : entry));
  },
  currentModels,
  parentId: () => detail?.id,
  localBusy,
  notice: (message) => notice(message),
  updateComposer,
  selected: () => selected,
  selectionVersion: () => selectionVersion,
  workspaceKey: () => sendWorkspaceKey(desktop.workspace),
  flushDraft: (options) => flushDraft(options),
  // A registry refresh during draft flush must not turn a pinned agent into
  // automatic routing. The main process validates the submitted selection.
  start: (input) => api.start(input),
  changeChat: (input) => api.changeChat(input),
  snapshot: () => api.snapshot(),
  clearDraftTimer,
  waitDraft: (root, chat) => draftWrites.wait(root, chat),
  finalizing,
  enterConversation: (key, finalText, sameTurn) => {
    if (!sameTurn) {
      selectConversation(key);
      composerFocus.setForSelection(true);
    }
    const projectRoot = currentProjectRoot();
    if (projectRoot) reading.clear(readingKey(projectRoot, key));
    primary.value = normalizePrimary(drafts.get(key)?.primary, desktop.agents);
    input.value = finalText;
    resizeInput();
    updateSession();
    notice();
  },
  showSnapshot: (next, options) => showSnapshot(next, options ?? {}),
  readDetail,
  errorText: errorMessage,
};

const previewPrediction = mountPrediction(input, () => composerSend.isComposing);
const composerSend = new ComposerSendController({
  elements: { form: element<HTMLFormElement>("task-form"), input, send, status: sendStatus },
  getSession: () => selected,
  getWorkspace: () => sendWorkspaceKey(desktop.workspace),
  getSelectionVersion: () => selectionVersion,
  canSubmit: () => !pending && !(startCruise.hidden ? send : startCruise).disabled,
  preview() {
    if (startCruise.hidden) return false;
    openCruiseFromDraft();
    return true;
  },
  requireModifier: () => preferences.sendWith === "modifier",
  onChange: () => updateComposer(),
  async perform(ticket): Promise<void> {
    const original = input.value;
    if (detail?.status === "running") {
      const target = steerTarget(detail);
      if (target)
        await performSend(ticket, sendRuntime, { steer: { ...target, submit: api.steerTask } });
      return;
    }
    if (
      detail?.intent === "deliver" &&
      detail.phase !== "done" &&
      (detail.status === "blocked" || detail.status === "cancelled")
    ) {
      const id = detail.id;
      const confirmed = await confirmAction(
        t("在这里开始新一轮？"),
        t("发送后，原任务将无法从检查点继续。要保留进度，请取消并选择「另开草稿」。"),
        t("发送新消息"),
      );
      if (
        !confirmed ||
        !composerSend.isCurrent(ticket) ||
        detail?.id !== id ||
        input.value !== original
      )
        return;
    }
    if (drafts.get(selected)?.intent !== "deliver") return performSend(ticket, sendRuntime);
    const { suite } = await api.protectionSettings(sendRuntime.parentId());
    if (!composerSend.isCurrent(ticket) || input.value !== original) return;
    if (
      suite &&
      !(await confirmAction(
        t("允许本次任务运行这些检查？"),
        t("实施、修复或复审后可能重复运行。请核对命令和目录。") + "\n\n" + suite.commands,
        t("允许并开始"),
      ))
    )
      return;
    if (
      composerSend.isCurrent(ticket) &&
      input.value === original &&
      drafts.get(selected)?.intent === "deliver"
    )
      await performSend(ticket, sendRuntime, { suiteDigest: suite?.digest });
  },
  onFailure: (ticket, error, current) => {
    if (!current) return;
    notice(
      ticket.accepted
        ? t("消息已发送，但刷新会话失败：") + errorMessage(error)
        : sendFailureMessage(errorMessage(error)),
    );
  },
  onSettled: (ticket) => {
    if (sendWorkspaceKey(desktop.workspace) !== ticket.workspace) return;
    if (selected !== (ticket.destination ?? ticket.session)) return;
    if (ticket.destination) {
      if (selectionVersion !== ticket.selectionVersion + 1) return;
    } else if (selectionVersion !== ticket.selectionVersion) {
      return;
    }
    if (!input.disabled && !element("chat-panel").hidden && !document.querySelector("dialog[open]"))
      input.focus();
  },
});

function notice(message?: string) {
  banner.textContent = message ?? "";
  banner.hidden = !message;
}
function showError(error: unknown) {
  notice(errorMessage(error));
}

const { choose, updateWelcome, focusOpenedWorkspace, observeGit } = mountWelcome(api, {
  current: () => desktop,
  apply: showSnapshot,
  pending: () => pending,
  notice,
});
const lightDialog = mountLight(api, showError, observeGit);
const lightResults = mountLightResults(api, {
  open: (path, automatic) => workbench.openArtifact(path, automatic),
  revise() {
    if (!input.value.trim()) {
      input.value = t("请继续调整试稿，暂时不要制作完整版本。");
      input.dispatchEvent(new Event("input"));
    }
    input.focus();
  },
  approve: (id) =>
    void action(async () => {
      if (detail?.id !== id || composerSend.isSending()) return;
      const draft = drafts.get(selected);
      if (input.value.trim() || draft?.clips?.length || draft?.handoff)
        throw new Error(t("请先发送或清除草稿、圈改和交接设置。"));
      if (workbench.hasUnsavedFiles())
        throw new Error(t("请先保存项目中所有未保存的文件，并等待写入完成。"));
      const team = draft?.team;
      await api.approveTrial({
        id,
        ...currentSelection(),
        modelSettings: currentModels(),
        ...(team && { team: { id: team.id, revision: team.revision } }),
      });
      showSnapshot(await api.snapshot());
      await readDetail();
    }),
  error: showError,
});

async function changeChat(project: ProjectChats, chat: ChatHead, change: ChatChange) {
  const next = await api.changeChat({ root: project.root, chat: chat.conversationId, change });
  showSnapshot(next);
  if (project.current && selected === chat.conversationId && "archived" in change) {
    if (change.archived) newChat();
    else input.focus();
  }
}
const showChatMenu = createChatMenu(changeChat, showError, (project, chat) =>
  previewChatCopy(api, project.root, chat),
);
element("chat-actions").onclick = () => {
  const head = activeHead();
  const project = desktop.projects.find((item) => item.current);
  if (project && head) showChatMenu(project, head, element("chat-actions"));
};
element("restore-chat").onclick = () => {
  const head = activeHead();
  const project = desktop.projects.find((item) => item.current);
  if (project && head) void changeChat(project, head, { archived: false }).catch(showError);
};
/** Explicit navigation can reveal a decision, but never make one. */
async function openTask(head: ChatHead) {
  if (head.cruiseId) return cruiseDialog(head.cruiseId);
  await selectChat(head.conversationId);
  if (selected !== head.conversationId || detail?.id !== head.id) return;
  if (head.pendingTask && !element("pending-task").hidden) {
    element("pending-task").click();
  } else if (head.awaitingApproval && detail.approval) {
    const command = element("approval-command");
    command.scrollIntoView({ block: "center" });
    command.focus({ preventScroll: true });
  } else if (head.locked || head.awaitingAcceptance) {
    const target = head.locked ? element("acknowledge") : scroll.querySelector(".task-outcome");
    target?.scrollIntoView({ block: "center" });
  }
}

function openSidebarItem(project: ProjectChats, chat?: string, task = false) {
  if (search.isOpen()) search.close(false);
  if (!project.current) {
    void api
      .navigate({ root: project.root, ...(chat && { chat }), ...(task && { task }) })
      .catch(showError);
  } else if (chat) selectChat(chat);
  else newChat();
}
const renderSidebar = createSidebar(
  openSidebarItem,
  showChatMenu,
  (project, anchor) => preferencesView.projectMenu(project, anchor),
  (id) => cruiseDialog(id),
);

function renderHistory() {
  const markers = sidebarDraftMarkers(desktop.projects, drafts);
  renderSidebar(desktop, selected, markers);
}
function navigation() {
  renderHistory();
  search.sync();
  element<HTMLButtonElement>("back").disabled = historyIndex === 0;
  element<HTMLButtonElement>("forward").disabled = historyIndex === history.length - 1;
}

function resizeInput() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 188) + "px";
}
function hydrateNewDrafts(snapshot: DesktopSnapshot) {
  const project = snapshot.projects.find((item) => item.current);
  for (const saved of project?.drafts ?? []) {
    if (!drafts.has(saved.id)) drafts.set(saved.id, blankDraft(saved.draft));
    if (!savedDrafts.has(saved.id)) savedDrafts.set(saved.id, saved.draft);
  }
}
function currentSelection() {
  return composerSelection(
    {
      primary: normalizePrimary(primary.value, desktop.agents),
      solo: routingSolo.checked,
    },
    desktop.agents,
  );
}
function activeReference() {
  const draft = drafts.get(selected);
  return draft?.intent === "deliver" ? draft.reference : undefined;
}
function saveDraft() {
  const current = drafts.get(selected);
  const selection = currentSelection();
  drafts.set(selected, {
    ...withDraftAgent(current ?? blankDraft(), selection.primary),
    text: taskText(current, input.value),
    isolated: placement.value === "worktree",
    solo: selection.collaboration === "solo",
  });
}
/** A new chat or an existing one stores its draft under its own local or conversation id. */
function draftTarget() {
  const project = selected.startsWith("draft:")
    ? desktop.projects.find((item) => item.current)
    : desktop.projects.find((item) => item.runs.some((run) => run.conversationId === selected));
  return project && { id: selected, root: project.root };
}
function draftText() {
  const text = taskText(drafts.get(selected), input.value);
  return text.trim() ? text : "";
}
function knownDraft(id: string) {
  if (savedDrafts.has(id)) return savedDrafts.get(id)!;
  for (const project of desktop.projects) {
    if (id.startsWith("draft:")) {
      const saved = project.drafts.find((draft) => draft.id === id);
      if (saved) return saved.draft;
    } else for (const run of project.runs) if (run.conversationId === id) return run.draft ?? "";
  }
  return "";
}
function currentSendContextKey() {
  return JSON.stringify([selectionVersion, sendWorkspaceKey(desktop.workspace)]);
}
function clearDraftTimer() {
  if (draftTimer === undefined) return;
  window.clearTimeout(draftTimer);
  draftTimer = undefined;
}
async function flushDraft(options: DraftFlushOptions = {}) {
  await flushComposerDraft(
    {
      clearTimer: clearDraftTimer,
      draftTarget,
      draftText,
      knownDraft,
      savedDrafts,
      write: (target, needed, save) => draftWrites.write(target, needed, save),
      changeChat: (input) => api.changeChat(input),
      contextKey: currentSendContextKey,
      showError,
    },
    options,
  );
}
function queueDraft() {
  const target = draftTarget();
  if (!target || knownDraft(target.id) === draftText()) return;
  clearDraftTimer();
  draftTimer = window.setTimeout(() => void flushDraft(), 250);
}
function restoreDraft() {
  const current = drafts.get(selected);
  placement.value = current?.isolated ? "worktree" : "auto";
  const chatAgent = detail?.intent === "deliver" ? "auto" : detail?.selection;
  primary.value = normalizePrimary(current ? draftAgent(current) : chatAgent, desktop.agents);
  routingSolo.checked = current?.solo ?? detail?.collaboration === "solo";
  routingAuto.checked = !routingSolo.checked;
  input.value = taskNote(current?.text ?? activeHead()?.draft ?? "", activeReference()?.body);
  resizeInput();
}
function currentModels(): ModelSettings {
  return resolveModelSettings(drafts.get(selected), detail, desktop.modelSettings);
}
function positionRoutingOptions() {
  if (!routingOpen) return;
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  options.style.width = popoverWidth(viewport.width) + "px";
  const anchor = routingButton.getBoundingClientRect();
  const borderHeight = options.offsetHeight - options.clientHeight;
  // scrollHeight is not affected by the previous max-height, so it reports
  // the full content height even while the panel is already scrollable.
  const placement = placePopover(
    anchor,
    viewport,
    options.scrollHeight + Math.max(0, borderHeight),
  );
  options.style.left = placement.left + "px";
  options.style.top = placement.top + "px";
  options.style.maxHeight = placement.maxHeight + "px";
}
function settings(open: boolean, restoreFocus = false) {
  if (open === routingOpen) return;
  if (open) {
    routingOpen = true;
    chatTeam.open();
    options.hidden = false;
    if (!options.matches(":popover-open")) options.showPopover();
    options.scrollTop = 0;
    routingButton.setAttribute("aria-expanded", "true");
    positionRoutingOptions();
    options
      .querySelector<HTMLInputElement>("input[name='routing']:checked")
      ?.focus({ preventScroll: true });
  } else {
    const hadFocus = options.contains(document.activeElement);
    routingOpen = false;
    chatTeam.close();
    if (options.matches(":popover-open")) options.hidePopover();
    options.hidden = true;
    routingButton.setAttribute("aria-expanded", "false");
    if (restoreFocus || hadFocus) routingButton.focus({ preventScroll: true });
  }
}
function repositionRoutingOptions(event?: Event) {
  const target = event?.target;
  if (target instanceof Node && options.contains(target)) return;
  positionRoutingOptions();
}
window.addEventListener("resize", repositionRoutingOptions);
window.addEventListener("scroll", repositionRoutingOptions, true);
function activeHead() {
  return desktop.runs.find((run) => run.conversationId === selected);
}
function toolRoot() {
  const head = activeHead();
  return (!head?.removed && head?.worktree?.root) || desktop.workspace?.root;
}
function localBusy() {
  return desktop.runs.some(
    (run) => !run.worktree && run.status === "running" && run.conversationId !== selected,
  );
}
function currentLayout() {
  return chatPanelLayout({ workspace: !!desktop.workspace, selected, detail: !!detail });
}

/** Workspace and panel changes are independent of typing in the composer. */
function updateSession() {
  const head = activeHead();
  const tree = head?.removed ? undefined : head?.worktree;
  const layout = currentLayout();
  const root = toolRoot();
  workbench.setWorkspace(root);
  terminal.setWorkspace(root);
  element("chat-actions").hidden = !head;
  element("review-changes").hidden = !desktop.runs.length;
  element("archived-notice").hidden = !head?.archived || !!head.removed;
  element("removed-notice").hidden = !head?.removed;
  const name = desktop.workspace ? folderName(desktop.workspace.cwd) : t("选择项目");
  element("workspace-name").textContent = name;
  element<HTMLButtonElement>("view-git").disabled = !desktop.workspace;
  element<HTMLButtonElement>("nav-files").disabled = !desktop.workspace;
  element("workspace-name").title = desktop.workspace?.cwd ?? "";
  const branch = desktop.workspace ? sessionBranch(desktop.workspace.branch, tree) : undefined;
  element("workspace-branch").textContent = branch?.text ?? "";
  element("workspace-branch").title = branch?.available
    ? (tree?.root ?? desktop.workspace?.root ?? "")
    : desktop.workspace
      ? t("当前工作区未检测到 Git 分支")
      : "";
  const branchBox = element("workspace-branch").parentElement;
  if (branchBox) {
    branchBox.dataset.available = String(!!branch?.available);
    branchBox.hidden = !!detail?.light;
  }
  element("task-title").textContent = detail
    ? chatTitle(head?.conversationTitle ?? detail.conversationTitle)
    : layout === "loading"
      ? t("正在加载…")
      : t("新会话");
  element("task-title").title = element("task-title").textContent ?? "";
  element("chat-panel").dataset.layout = layout;
  element("compose").hidden = layout !== "welcome";
  element("detail").hidden = layout !== "thread";
  element("pick-workspace").hidden = !!desktop.workspace;
  element("light-project").hidden = !desktop.workspace;
  element("view-cruises").classList.toggle(
    "cruising",
    desktop.runs.some((run) => run.cruising),
  );
  updateReportBadge();
  reminders(desktop, unreadCruise, layout === "start");
  updateComposer();
  preferencesView.syncSkills();
}

function updateComposer() {
  const head = activeHead();
  const tree = head?.removed ? undefined : head?.worktree;
  const readOnly = !!head?.archived || !!head?.removed;
  const submitting = composerSend.isSending(selected);
  const settling = finalizing.has(selected);
  const starting = submitting || settling;
  const running = detail?.status === "running";
  const activePlan = running && !!currentChatPlan(detail);
  const steer = steerTarget(detail);
  const loading = currentLayout() === "loading";
  const wrongFolder = !!detail && !tree && detail.cwd !== desktop.workspace?.cwd;
  // An unfinished agent turn has no answer to continue from, even without a pending attempt.
  const locked = !!detail?.locked || (detail?.mode === "agent" && detail.status === "blocked");
  lightResults.update(detail, desktop.workspace?.root, readOnly);
  transcript.pendingTask?.(!readOnly && head?.id === detail?.id ? head : undefined, desktop);
  const models = currentModels();
  const intent = drafts.get(selected)?.intent;
  const delivery = intent === "deliver";
  const reference = activeReference();
  const discussing = intent === "discuss";
  const curated = drafts.get(selected)?.handoff;
  const team = curated ? undefined : drafts.get(selected)?.team;
  const kickoff =
    goalDraft() &&
    currentLayout() === "start" &&
    !intent &&
    !curated &&
    !team &&
    !drafts.get(selected)?.clips?.length &&
    !detail?.light;
  const projectChat = !kickoff && !delivery && !curated && !detail?.light;
  const toolbar = composerToolbarView({
    agents: desktop.agents,
    coordinator: desktop.coordinator,
    actualPrimary: detail?.actualPrimary,
    roles: desktop.projectRoles,
    modelSettings: models,
    draft: {
      text: reference?.kind === "plan" ? draftText() : input.value,
      primary: normalizePrimary(primary.value, desktop.agents),
      solo: !delivery && (!!curated || routingSolo.checked),
    },
    workspace: !!desktop.workspace,
    pending,
    loading,
    wrongFolder,
    locked,
    readOnly,
    starting,
    headRunning: head?.status === "running",
    running,
    cancelRequested: !!detail?.cancelRequested,
  });
  input.disabled =
    pending || settling || loading || readOnly || !desktop.workspace || (starting && !!reference);
  taskModes(
    curated?.readOnly ? "discuss" : intent,
    kickoff || readOnly || !!detail?.light || running || loading || !desktop.workspace,
    input.disabled || starting || locked || wrongFolder,
    !!curated,
  );
  element("routing-choices").hidden = delivery;
  element("route-flexible").textContent = discussing
    ? t("允许候补")
    : projectChat
      ? t("先规划")
      : toolbar.primary === "auto"
        ? t("自动分工")
        : t("允许委派");
  element("route-single").textContent = discussing
    ? t("不换人")
    : projectChat
      ? t("单人执行")
      : toolbar.primary === "auto"
        ? t("自动选一位")
        : t("只用这一位");
  element("routing-primary-label").textContent = delivery ? t("实施者") : t("主 Agent");
  const cruiseButton = element<HTMLButtonElement>("task-cruise");
  cruiseButton.hidden = !head?.cruiseId;
  cruiseButton.onclick = () => {
    if (head?.cruiseId) cruiseDialog(head.cruiseId);
  };
  if (primary.value !== toolbar.primary) primary.value = toolbar.primary;
  primary.disabled = toolbar.primaryDisabled || !!team || activePlan;
  modelButton.disabled = toolbar.modelDisabled || !!team;
  placement.disabled = toolbar.primaryDisabled || running || readOnly;
  routingButton.disabled = !!curated || toolbar.routingDisabled || activePlan;
  if (routingOpen && (routingButton.disabled || readOnly)) settings(false);
  draftClips(drafts.get(selected)?.clips, starting, (id) => {
    const draft = drafts.get(selected);
    if (!draft?.clips || composerSend.isSending(selected)) return;
    const next = removeClipText(input.value, draft.clips.find((c) => c.id === id)?.insertion);
    draft.clips = draft.clips.filter((c) => c.id !== id);
    workbench.discardMark(id);
    if (next !== input.value) {
      input.value = next;
      input.dispatchEvent(new Event("input"));
    }
    updateComposer();
  });
  const needsConfirmation = composeContext.update();
  const canSuggest =
    !delivery &&
    preferences.predictions !== "off" &&
    !starting &&
    !running &&
    !locked &&
    !readOnly &&
    !wrongFolder &&
    !loading &&
    !curated &&
    !needsConfirmation &&
    !drafts.get(selected)?.clips?.length &&
    detail?.status === "succeeded" &&
    detail.conversationId === selected &&
    head?.id === detail.id &&
    !detail.fork?.pending;
  previewPrediction(detail?.id, canSuggest ? detail?.prediction : undefined);
  element("task-form").hidden = readOnly;
  stop.hidden = !running;
  stop.disabled = toolbar.stopDisabled;
  const planning = projectChat && (discussing || toolbar.collaboration === "auto");
  const planner =
    planning && !running && !input.disabled && !toolbar.hint
      ? plannerNotice(
          desktop,
          team ? "auto" : toolbar.primary,
          discussing,
          toolbar.collaboration === "solo",
          team?.planners,
        )
      : undefined;
  const longMessage = !!steer && input.value.trim().length > CHANNEL_MESSAGE_LIMIT;
  const clips = !!drafts.get(selected)?.clips?.length;
  send.hidden = (running && !steer) || kickoff;
  send.disabled = running
    ? !steer ||
      !projectChat ||
      clips ||
      longMessage ||
      !input.value.trim() ||
      input.disabled ||
      starting ||
      wrongFolder ||
      locked ||
      needsConfirmation
    : toolbar.sendDisabled ||
      !!planner?.blocked ||
      needsConfirmation ||
      (!!reference && !reference.body.trim());
  const title = steer ? t("发送并重新规划 · Enter") : toolbar.sendTitle;
  const sendTitle =
    preferences.sendWith === "modifier"
      ? title.replace("Enter", api.isMac ? "⌘ + Enter" : "Ctrl + Enter")
      : title;
  applySendFeedback({ send, status: sendStatus }, starting && (!running || activePlan), sendTitle);
  if (!starting && steer) send.ariaLabel = t("发送并重新规划");
  if (!starting && delivery) send.title = send.ariaLabel = t("开始单项任务");
  input.ariaLabel = kickoff ? t("巡航目标") : steer ? t("补充要求") : t("发送消息");
  if (kickoff) input.placeholder = t("设定目标，逐轮执行、审查并提交到本地");
  else if (steer) input.placeholder = t("补充要求，让规划者调整方案");
  else if (activePlan) input.placeholder = t("正在切换步骤，可以先起草要求");
  else if (running && detail?.live) input.placeholder = t("起草下一条消息，当前任务结束后可发送");
  else
    input.placeholder = reference
      ? reference.kind === "revision"
        ? t("还需要调整哪里？")
        : t("补充要求（可选）")
      : delivery
        ? t("描述要交付的改动与验收条件")
        : intent === "discuss"
          ? t("想先讨论什么？")
          : planning && !detail
            ? t("提问只读，改动先规划。@ 引用文件")
            : t("提问或描述改动，@ 引用文件");
  const problem =
    toolbar.hint ||
    (planner?.blocked
      ? planner.message
      : longMessage
        ? t("请将消息缩短至 {0} 个字符以内。", CHANNEL_MESSAGE_LIMIT)
        : steer && clips
          ? t("当前步骤仅接收文字。请移除选区，或等本轮结束后再发送。")
          : "");
  agentHint.hidden = !problem || readOnly;
  element("agent-hint-text").textContent = problem;
  element("agent-help").hidden = !toolbar.noAgents || wrongFolder || locked;
  const plannerHint = !planner?.blocked && planner?.message;
  summary.dataset.source = steer || plannerHint ? "actual" : toolbar.executor.source;
  summary.textContent = steer
    ? t("发送后将停止当前步骤，重新规划。")
    : plannerHint ||
      (toolbar.executor.source === "actual"
        ? (running ? t("正在执行 · ") : t("上轮执行 · ")) + toolbar.executor.label
        : toolbar.summary);
  summary.hidden = steer
    ? !input.value.trim()
    : !plannerHint && (activePlan || delivery || discussing || !!detail?.outcome);
  const roles = effectiveRoles(models, desktop.projectRoles);
  assignment(
    delivery && !running && !readOnly && !loading && !team ? roles : undefined,
    toolbar.primary,
    desktop.agents,
  );
  element("draft-chat").hidden = startCruise.hidden = !kickoff;
  startCruise.disabled = element<HTMLButtonElement>("mode-cruise").disabled;
  element("task-form").classList.toggle("cruise-draft", kickoff);
  element("task-form").classList.toggle("steering", activePlan);
  element("starter-actions").hidden = !!intent || !!curated || !!team;
  element("start-header").hidden = !kickoff;
  const solo = toolbar.collaboration === "solo";
  const automatic = toolbar.primary === "auto";
  const modeTitle = delivery
    ? t("分工与模型")
    : discussing
      ? t("只读讨论")
      : projectChat
        ? solo
          ? t("单人执行")
          : t("先规划")
        : undefined;
  const automaticChoice = primary.options[0];
  const autoName = delivery || projectChat ? t("自动选人") : solo ? t("自动选一位") : t("自动分工");
  if (automaticChoice && automaticChoice.text !== autoName) automaticChoice.text = autoName;
  const routeName =
    team?.name ??
    (discussing ? (solo ? t("不换人") : t("允许候补")) : modeTitle) ??
    (automatic ? t("协作设置") : solo ? t("仅主 Agent") : t("允许委派"));
  element("routing-text").textContent = routeName;
  modelButton.hidden = delivery || !!team || automatic;
  primary.parentElement!.hidden = !!team;
  routingButton.ariaLabel = delivery && !team ? routeName : routeName + " · " + t("分工与模型");
  routingButton.title = routingButton.ariaLabel;
  element("primary-agent").ariaLabel = delivery ? t("实施者") : t("主 Agent");
  element("routing-info").textContent = delivery
    ? t("指定的 Agent 负责实施，另行独立审查。")
    : discussing
      ? t("只读分析，不委派。允许候补时，其他 Agent 可在首选不可用时接手。")
      : planning
        ? t("只读规划。提问直接回答，改动交给执行者，遇阻时重新规划。")
        : team
          ? toolbar.collaboration === "solo"
            ? t("每轮只选一位团队成员，不委派、不换人。")
            : t("对话按任务选择团队成员，单项任务和巡航按角色分工。")
          : toolbar.routingNote;
  element("routing-info").title = team || modeTitle ? "" : toolbar.routingInfo;
  updateRoutingFields({
    agents: desktop.agents,
    roles,
    primary: toolbar.primary,
    solo: discussing || solo,
    team: !!team,
    disabled: routingButton.disabled || running || readOnly,
  });
  routingModels.hidden = !!team || toolbar.noAgents;
  routingModels.disabled = modelButton.disabled;
  routingModels.title = toolbar.modelTitle;
  element("routing-model-name").textContent =
    toolbar.primary === "auto" ? t("按 Agent 配置") : toolbar.modelSummary;
  element("model-option-text").textContent = team ? t("团队模型") : toolbar.modelSummary;
  modelButton.title = toolbar.modelTitle;
  modelButton.setAttribute("aria-label", t("模型设置 · ") + toolbar.modelSummary);
  const configured = toolbar.primary !== "auto" ? models.models[toolbar.primary] : undefined;
  primary.title =
    toolbar.primary === "auto"
      ? t("发送时自动选择 Agent")
      : t("主 Agent：") + toolbar.primaryLabel + (configured ? " · " + configured : "");
  if (delivery) primary.title = t("实施者") + " · " + (automatic ? autoName : toolbar.primaryLabel);
  const parallel = !kickoff && localBusy();
  element("auto-placement").textContent = parallel ? t("自动并行") : t("本机");
  element("placement-label").hidden = !!detail?.light || !!tree || readOnly;
  element("copy-worktree").hidden = !tree;
  element("copy-worktree").title = t("复制工作树路径 · ") + (tree?.root ?? "");
  const hint = element("isolation-hint");
  hint.hidden =
    readOnly ||
    running ||
    !!detail?.light ||
    (!starting && (!!tree || (!parallel && placement.value === "auto")));
  hint.textContent = starting
    ? t("正在准备会话工作区…")
    : t("将在独立工作树中执行。起点为当前提交，不含未提交的改动。");
  element<HTMLButtonElement>("attach").disabled = input.disabled;
  if (routingOpen) positionRoutingOptions();
  updateJumpButton();
}

function scrollMetrics(): ScrollMetrics {
  return {
    scrollTop: scroll.scrollTop,
    scrollHeight: scroll.scrollHeight,
    clientHeight: scroll.clientHeight,
  };
}
function activeReadingKey() {
  const projectRoot = currentProjectRoot();
  if (!projectRoot || !desktop.workspace || !detail || selected.startsWith("draft:")) return;
  return readingKey(projectRoot, selected);
}
function liveText(view: RunDetail) {
  return liveOutputText(view, streams);
}
function updateJumpButton() {
  const key = activeReadingKey();
  const state = key ? reading.get(key) : undefined;
  const visible =
    !!key &&
    !!detail &&
    element("chat-panel").dataset.layout === "thread" &&
    jumpButtonVisible(state, scrollMetrics());
  jumpEnd.hidden = !visible;
}
function scrollBottom() {
  scroll.scrollTop = scroll.scrollHeight;
  const key = activeReadingKey();
  if (key) reading.followToBottom(key, scrollMetrics());
  updateJumpButton();
}
function syncAfterResize() {
  const key = activeReadingKey();
  const state = key ? reading.get(key) : undefined;
  if (state?.follow) scrollBottom();
  else if (state) scroll.scrollTop = state.scrollTop;
  updateJumpButton();
}
scroll.onscroll = () => {
  const key = activeReadingKey();
  if (key) reading.recordScroll(key, scrollMetrics());
  updateJumpButton();
};
jumpEnd.onclick = () => {
  scrollBottom();
  scroll.focus({ preventScroll: true });
};
window.addEventListener("resize", syncAfterResize);
if (typeof ResizeObserver !== "undefined")
  new ResizeObserver(syncAfterResize).observe(element("chat-panel"));

function renderLive(view: RunDetail) {
  const live = element("stream-text");
  if (view.status !== "running") {
    live.hidden = true;
    live.textContent = "";
    streams.release(view.id);
    return;
  }
  const text = liveText(view);
  live.hidden = !text;
  live.textContent = text;
}

function renderApproval(view: RunDetail) {
  const approval = view.approval;
  const box = element("command-approval");
  box.hidden = !approval;
  if (!approval) {
    for (const id of ["approval-reason", "approval-cwd", "approval-command"])
      element(id).textContent = "";
    return;
  }
  element("approval-title").textContent = t("允许 ") + approval.agent + t(" 执行这条命令吗？");
  element("approval-reason").textContent = approval.reason
    ? t("Agent 说明 · ") + approval.reason
    : "";
  element("approval-cwd").textContent = approval.cwd;
  element("approval-command").textContent = approval.command;
  for (const accept of [true, false]) {
    const button = element<HTMLButtonElement>(accept ? "accept-command" : "decline-command");
    button.disabled = pending || view.cancelRequested;
    button.onclick = () =>
      void action(async () => {
        if (detail?.id !== view.id || detail.approval?.id !== approval.id) return;
        await api.decideCommand({ run: view.id, id: approval.id, accept });
        await readDetail();
      });
  }
}

async function readDetail() {
  const head = activeHead();
  if (!head) return;
  const version = selectionVersion;
  const projectRoot = currentProjectRoot();
  const key =
    projectRoot && !selected.startsWith("draft:") ? readingKey(projectRoot, selected) : undefined;
  const load = detailLoads.begin();
  const view = await api.task(head.id);
  if (
    !detailLoads.isCurrent(load) ||
    version !== selectionVersion ||
    head.id !== activeHead()?.id ||
    view.conversationId !== selected ||
    !key ||
    projectRoot !== currentProjectRoot()
  )
    return;
  // When a live update moves the 30-turn window, replace its overlapping
  // tail without losing the earlier pages the user explicitly opened.
  if (detail && historyExpanded && view.hasEarlier) {
    const overlap = detail.conversation.findIndex((turn) => turn.id === view.conversation[0]?.id);
    if (overlap > 0) {
      view.conversation = [...detail.conversation.slice(0, overlap), ...view.conversation];
      view.hasEarlier = !!detail.hasEarlier;
    }
  }
  const first = !detail;
  const stateBefore = reading.get(key);
  const returning = first && !!stateBefore?.loaded;
  const signature = contentSignature(view.conversation, view.status, liveText(view));
  const empty = view.conversation.length === 0 && !liveText(view) && view.status !== "running";
  const scrollTopBefore = scroll.scrollTop;
  if (
    view.status !== "running" &&
    (detail?.status === "running" || (detail && detail.id !== view.id) || finalizing.has(selected))
  )
    workbench.refreshAfterRun();
  detail = view;
  if (first && view.team && !drafts.has(selected)) {
    drafts.set(selected, {
      ...blankDraft(activeHead()?.draft ?? ""),
      team: view.team,
      ...(view.intent === "discuss" && { intent: "discuss" }),
      solo: view.collaboration === "solo",
    });
  }
  if (first && view.intent === "discuss" && !drafts.get(selected)?.handoff) {
    const current = drafts.get(selected);
    if (!current)
      drafts.set(selected, {
        ...blankDraft(activeHead()?.draft ?? ""),
        primary: view.selection,
        solo: view.collaboration === "solo",
        intent: "discuss",
      });
  }
  if (first) {
    restoreDraft();
    updateSession();
  } else updateComposer();
  transcript.render(view, desktop, head);
  renderLive(view);
  renderApproval(view);
  taskLive.update({
    runId: view.id,
    conversationId: view.conversationId,
    status: view.status,
    cancelRequested: view.cancelRequested,
    live: currentChatPlan(view) ? undefined : view.live,
  });
  if (first) {
    if (composerFocus.consume() && !input.disabled && !element("chat-panel").hidden)
      input.focus({ preventScroll: true });
  }
  if (empty && stateBefore?.loaded) {
    reading.clear(key);
    scroll.scrollTop = 0;
    updateJumpButton();
    return;
  }
  if (!stateBefore || !stateBefore.loaded) {
    reading.openFresh(key, signature);
    scrollBottom();
  } else if (stateBefore.follow) {
    reading.observeContent(key, signature);
    scrollBottom();
  } else {
    const { changed } = reading.observeContent(key, signature);
    scroll.scrollTop = returning ? stateBefore.scrollTop : scrollTopBefore;
    stateBefore.scrollTop = scroll.scrollTop;
    if (changed) reading.contentArrived(key);
    updateJumpButton();
  }
  if (messageTarget) void revealMessage().catch(showError);
}

let messageTarget: MessageMatch | undefined;
let jumpSequence = 0;
async function revealMessage() {
  const target = messageTarget;
  messageTarget = undefined;
  if (!target || target.chat !== selected) return;
  const ticket = ++jumpSequence;
  const version = selectionVersion;
  if (!detail?.conversation.some((turn) => turn.id === target.turn)) {
    await loadEarlierTurns(target.turn);
    if (version !== selectionVersion || ticket !== jumpSequence) return;
  }
  const index = detail?.conversation.findIndex((turn) => turn.id === target.turn) ?? -1;
  const pair = scroll.querySelectorAll<HTMLElement>(".turn")[index];
  const turn =
    target.steerIndex === undefined
      ? pair?.querySelector<HTMLElement>('[data-message="' + target.field + '"]')
      : pair?.querySelectorAll<HTMLElement>('[data-message="steer"]')[target.steerIndex];
  if (!turn) return notice(t("未能定位消息，请重新搜索。"));
  scroll.querySelector("[data-match]")?.removeAttribute("data-match");
  const collapsed = turn.closest("details");
  if (collapsed) collapsed.open = true;
  turn.dataset.match = "";
  turn.scrollIntoView({ block: "start" });
  scroll.focus({ preventScroll: true });
  window.setTimeout(() => {
    if (ticket === jumpSequence) delete turn.dataset.match;
  }, 2400);
}

async function loadEarlierTurns(until?: string) {
  const root = currentProjectRoot();
  const before = detail?.conversation[0]?.id;
  const key = activeReadingKey();
  const version = selectionVersion;
  if (!root || !before || !key || !detail?.hasEarlier) return;
  // Collect older pages off-screen. A jump to an old turn should lay out
  // the transcript once, and leave a more recent navigation untouched.
  const ticket = jumpSequence;
  let cursor = before;
  let hasEarlier: boolean;
  const earlier: RunDetail["conversation"] = [];
  do {
    const page = await api.earlierTurns({ root, chat: selected, before: cursor });
    if (
      version !== selectionVersion ||
      key !== activeReadingKey() ||
      ticket !== jumpSequence ||
      !detail ||
      before !== detail.conversation[0]?.id
    )
      return;
    const first = page.conversation[0]?.id;
    if (!first || first === cursor) return;
    earlier.unshift(...page.conversation);
    hasEarlier = !!page.hasEarlier;
    cursor = first;
    if (!until || page.conversation.some((turn) => turn.id === until)) break;
  } while (hasEarlier && earlier.length + detail.conversation.length < messageWindow);
  const { scrollTop, scrollHeight } = scroll;
  const focused = document.activeElement?.classList.contains("earlier-turns");
  historyExpanded = true;
  detail.conversation = [...earlier, ...detail.conversation];
  detail.hasEarlier = hasEarlier;
  transcript.render(detail, desktop, activeHead());
  // Keep the old first message at the same screen position.
  scroll.scrollTop = scrollTop + scroll.scrollHeight - scrollHeight;
  if (focused) scroll.focus({ preventScroll: true });
  reading.observeContent(
    key,
    contentSignature(detail.conversation, detail.status, liveText(detail)),
  );
  reading.recordScroll(key, scrollMetrics());
  updateJumpButton();
}

function selectConversation(key: string) {
  messageTarget = undefined;
  if (historyExpanded) {
    const current = activeReadingKey();
    if (current) reading.clear(current);
    historyExpanded = false;
  }
  selected = key;
  selectionVersion++;
  detail = undefined;
  transcript.clear();
  taskLive.clear();
  jumpEnd.hidden = true;
}

function selectChat(key: string, record = true, focusComposer = true) {
  if (key === selected) {
    workbench.chat();
    input.focus();
    return;
  }
  if (!key.startsWith("draft:") && !desktop.runs.some((run) => run.conversationId === key)) return;
  if (detail || selected.startsWith("draft:")) saveDraft();
  void flushDraft();
  const root = currentProjectRoot();
  if (detail && root) reading.recordScroll(readingKey(root, selected), scrollMetrics());
  if (record) {
    history = history.slice(0, historyIndex + 1);
    history.push(key);
    historyIndex = history.length - 1;
  }
  selectConversation(key);
  settings(false);
  notice();
  workbench.chat();
  composerFocus.setForSelection(focusComposer);
  restoreDraft();
  navigation();
  updateSession();
  if (key.startsWith("draft:") && focusComposer) input.focus();
  else if (!key.startsWith("draft:")) return readDetail().catch(showError);
}
function forkChat(from: string) {
  const root = currentProjectRoot();
  if (!root || !detail || composerSend.isSending(selected)) return;
  const chat = selected;
  const key = currentSendContextKey();
  void action(async () => {
    saveDraft();
    await flushDraft({ rethrow: true });
    if (key !== currentSendContextKey()) return;
    const { id, snapshot } = await api.forkChat({ root, chat, from });
    if (
      key !== currentSendContextKey() ||
      sendWorkspaceKey(snapshot.workspace) !== sendWorkspaceKey(desktop.workspace)
    )
      return;
    showSnapshot(snapshot);
    selectChat(id);
  });
}

function useChat() {
  if (goalDraft()) {
    if (!draftText()) {
      selectChat(newDraftId(), false);
      history[historyIndex] = selected;
      return;
    }
    // A typed goal may be used as a chat in this window. If the app quits
    // before sending, fall back to the non-dispatching preview on reopen.
    saveDraft();
    drafts.get(selected)!.useChat = true;
    updateComposer();
  }
  workbench.chat();
  input.focus();
}
function newChat(event?: Event) {
  if (search.isOpen()) search.close(false);
  if (!desktop.workspace) {
    choose(event);
    return;
  }
  if (selected.startsWith("draft:") && !draftText()) return useChat();
  selectChat(newDraftId());
}
function currentProjectRoot() {
  return desktop.projects.find((project) => project.current)?.root;
}
function restorePanelContext(context: PanelContext | undefined) {
  if (!context) return;
  const project = desktop.projects.find((item) => item.current);
  const target = panelRestoreTarget(context, {
    projectRoot: currentProjectRoot(),
    selected,
    hasConversation: (id) =>
      desktop.runs.some((run) => run.conversationId === id) ||
      (id.startsWith("draft:") &&
        (drafts.has(id) || !!project?.drafts.some((draft) => draft.id === id))),
  });
  if (!target) {
    composerFocus.setForSelection(false);
    return;
  }
  const restored = historyAfterPanelRestore(history, historyIndex, target);
  history = restored.entries;
  historyIndex = restored.index;
  selectChat(target, false, false);
  context.trigger.focus();
}
function moveHistory(direction: number) {
  const index = historyIndex + direction;
  const target = history[index];
  if (target) {
    historyIndex = index;
    selectChat(target, false);
    navigation();
  }
}
element("back").onclick = () => moveHistory(-1);
element("forward").onclick = () => moveHistory(1);

function workspaceContextKey(workspace: DesktopSnapshot["workspace"]) {
  return JSON.stringify([
    workspace?.cwd ?? null,
    workspace?.root ?? null,
    workspace?.branch ?? null,
  ]);
}

function showSnapshot(next: DesktopSnapshot, options: { preserveNotice?: boolean } = {}) {
  const previous = desktop.workspace?.cwd;
  const previousRoot = desktop.workspace?.root;
  const readingTarget = activeReadingKey();
  const previousWorkspaceContext = workspaceContextKey(desktop.workspace);
  const switched = next.workspace?.cwd !== previous || next.workspace?.root !== previousRoot;
  if (switched) void flushDraft();
  if (switched && readingTarget) reading.recordScroll(readingTarget, scrollMetrics());
  desktop = next;
  syncPrimaryOptions();
  if (switched) {
    drafts = switchProjectDrafts(projectDrafts, previousRoot, next.workspace?.root, drafts);
    savedDrafts.clear();
    hydrateNewDrafts(next);
    const restored = next.projects.find((project) => project.current)?.drafts.at(-1);
    selectConversation(restored?.id ?? newDraftId(true));
    composerFocus.setForSelection(true);
    history = [selected];
    historyIndex = 0;
    restoreDraft();
    quota.workspaceChanged();
  }
  if (workspaceContextKey(desktop.workspace) !== previousWorkspaceContext)
    cruiseDialog.workspaceChanged();
  if (next.issue && !options.preserveNotice) notice(next.issue);
  navigation();
  updateSession();
  updateWelcome();
  preferencesView.refresh();
  if (
    next.workspace &&
    !previous &&
    document.activeElement === document.body &&
    !document.querySelector("dialog[open]")
  )
    input.focus();
}

/** Registered agents become select options when the registry changes. */
function syncPrimaryOptions() {
  const ids = JSON.stringify(desktop.agents.map(({ id, label }) => [id, label]));
  if (ids === primaryIds) return;
  primaryIds = ids;
  const value = normalizePrimary(primary.value, desktop.agents);
  primary.replaceChildren(
    new Option(t("自动选人"), "auto"),
    ...desktop.agents.map((agent) => new Option(agent.label, agent.id)),
  );
  primary.value = value;
}

async function sync() {
  if (syncing || pending) return;
  syncing = true;
  const version = selectionVersion;
  try {
    const next = await api.snapshot();
    if (pending || version !== selectionVersion) return;
    showSnapshot(next);
    const head = activeHead();
    if (
      head &&
      (!detail ||
        head.id !== detail.id ||
        detail.status === "running" ||
        detail.status !== head.status)
    )
      await readDetail();
  } catch (error) {
    showError(error);
  } finally {
    syncing = false;
  }
}

async function action(execute: () => Promise<void>) {
  if (pending) return;
  pending = true;
  notice();
  updateComposer();
  try {
    await execute();
  } catch (error) {
    showError(error);
  } finally {
    pending = false;
    updateComposer();
  }
}
element("toggle-quota").onclick = () => {
  if (element("quota").hidden) {
    workbench.setQuota(true);
    element("close-quota").focus();
    void quota.refresh();
  } else closeQuotaPanel();
};
element("new-task").onclick = newChat;
element("rail-new-chat").onclick = newChat;
element("sidebar-toggle").onclick = workbench.toggleSidebar;
function closeQuotaPanel() {
  workbench.setQuota(false);
  element("toggle-quota").focus();
}
element("close-quota").onclick = closeQuotaPanel;
document.addEventListener("keydown", (event) => {
  if (
    event.key !== "Escape" ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.defaultPrevented ||
    document.querySelector("dialog[open]") ||
    routingOpen ||
    document.querySelector(":popover-open:not(#rail-tooltip)") ||
    element("quota").hidden
  )
    return;
  event.preventDefault();
  closeQuotaPanel();
});
mountComposerReferences(api, input, currentSendContextKey, toolRoot);

function deliveryDraft(text: string, kind: "plan" | "revision" | "resume") {
  if (
    input.disabled ||
    drafts.get(selected)?.handoff ||
    drafts.get(selected)?.clips?.length ||
    composerSend.isSending(selected)
  ) {
    notice(t("请先处理当前的交接或选区，再创建单项任务。"));
    return;
  }
  if (kind === "resume") return setIntent("deliver", text);
  const existing = drafts.get(selected)?.reference;
  if (existing) {
    if (existing.kind !== kind || existing.body !== text)
      return notice(t("请先核对或移除单项任务中的引用。"));
    return setIntent("deliver");
  }
  setIntent("deliver", taskNote(input.value, text), { kind, body: text });
}

function setIntent(intent: TaskIntent, note = input.value, reference?: ComposerDraft["reference"]) {
  const current = drafts.get(selected);
  if (input.disabled || composerSend.isSending(selected) || current?.handoff) return;
  const next = current ? { ...current } : { ...blankDraft(), primary: currentSelection().primary };
  if (reference) next.reference = reference;
  if (intent) next.intent = intent;
  else delete next.intent;
  if (taskText(next, note).length > taskLimit) {
    notice(t("任务过长，请先精简草稿。"));
    return;
  }
  settings(false);
  primary.value = normalizePrimary(draftAgent(next), desktop.agents);
  drafts.set(selected, next);
  if (note !== input.value) {
    input.value = note;
    resizeInput();
  }
  changeDraft();
  input.focus();
}

// Only a plain draft shares its text. An edited handoff, attachment, team or
// worktree must never silently widen the grants on a different execution.
function cruiseDraft(): CruiseSeed {
  const key = workspaceContextKey(desktop.workspace);
  const chat = selected;
  const draft = drafts.get(chat);
  const shared =
    !input.disabled &&
    detail?.status !== "running" &&
    !detail?.locked &&
    !detail?.light &&
    !draft?.handoff &&
    !draft?.clips?.length &&
    !workbench.hasUnsavedFiles() &&
    !composerSend.isSending(chat) &&
    !activeHead()?.cruiseId;
  const task = shared ? taskText(draft, input.value) : "";
  const team = shared && draft?.team;
  return {
    task,
    draftKey: (!shared ? "separate:" : activeReference() ? "reference:" : "composer:") + chat,
    ...cruiseIntent(task),
    ...(team && { teamId: team.id, teamRevision: team.revision }),
    ...(shared && {
      fromChat: !!task && !goalDraft(),
      fromWorktree: !!activeHead()?.worktree,
      preferWorktree: !detail && placement.value === "worktree",
    }),
    ...(shared &&
      !activeReference() && {
        saveDraft(text: string) {
          if (
            activeReference() ||
            text.length > input.maxLength ||
            text === task ||
            input.value !== task ||
            selected !== chat ||
            key !== workspaceContextKey(desktop.workspace)
          )
            return;
          input.value = text;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        },
      }),
  };
}
function changeDraft() {
  saveDraft();
  queueDraft();
  updateComposer();
  navigation();
}
input.oninput = () => {
  resizeInput();
  changeDraft();
};
// Suggestions populate the regular draft. Sending still requires an explicit action.
for (const button of document.querySelectorAll<HTMLButtonElement>(
  "#starter-actions [data-prompt]",
)) {
  button.onclick = () => {
    if (
      input.disabled ||
      input.value ||
      !button.dataset.prompt ||
      element("chat-panel").dataset.layout !== "start"
    )
      return;
    input.value = button.dataset.prompt;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  };
}
primary.onchange = () => {
  const curated = drafts.get(selected)?.handoff;
  if (curated && primary.value !== curated.recipient) {
    const next = primary.value;
    primary.value = curated.recipient;
    composeContext.show(next === "auto" ? undefined : next);
    return;
  }
  changeDraft();
  preferencesView.syncSkills();
};
placement.onchange = changeDraft;
element("copy-worktree").onclick = () => {
  const root = activeHead()?.worktree?.root;
  if (root) void api.copy(root).then(() => notice(t("已复制工作树路径 · ") + root), showError);
};
const openModelSettings = mountModelSettings(api);
routingModels.onclick = () => {
  settings(false, true);
  modelButton.click();
};
modelButton.onclick = () => {
  const root = desktop.workspace?.root;
  if (!root) return;
  const origin = selected;
  const models = currentModels();
  openModelSettings(
    root,
    cloneModelSettings({ ...models, roles: effectiveRoles(models, desktop.projectRoles) }),
    desktop.agents,
    (settings, next) => {
      if (desktop.workspace?.root !== root) return;
      if (next) showSnapshot(next);
      if (selected !== origin) return;
      saveDraft();
      const current = drafts.get(origin);
      if (current) drafts.set(origin, applyModelSettingsToDraft(current, settings));
      updateComposer();
    },
  );
};
routingAuto.onchange = changeDraft;
routingSolo.onchange = changeDraft;
routingButton.onclick = () => settings(!routingOpen);
element("agent-fit").onclick = () => {
  const origin = currentSendContextKey();
  const registered = desktop.agents.map((item) => item.id);
  const task = draftText();
  settings(false);
  showProfiles(api, {
    task,
    chat: true,
    ...(!primary.disabled &&
      !drafts.get(selected)?.handoff && {
        apply: (picks) => {
          const id = registered[picks[0]!.index];
          if (
            !id ||
            currentSendContextKey() !== origin ||
            draftText() !== task ||
            primary.disabled ||
            desktop.agents[picks[0]!.index]?.id !== id
          )
            throw new Error(t("当前项目已切换。"));
          saveDraft();
          const current = drafts.get(selected)!;
          if (current.handoff || current.team) throw new Error(t("请重新检查当前项目。"));
          drafts.set(selected, applyRecommendation(current, currentModels(), id, picks[0]!.model));
          primary.value = id;
          primary.dispatchEvent(new Event("change"));
        },
      }),
  });
};
function dismissOutsideRouting(event: Event) {
  if (
    routingOpen &&
    event.target instanceof Node &&
    !options.contains(event.target) &&
    !routingButton.contains(event.target)
  )
    settings(false);
}
document.addEventListener("pointerdown", dismissOutsideRouting);
document.addEventListener("focusin", dismissOutsideRouting);
document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (
    event.key === "Escape" &&
    routingOpen &&
    !event.defaultPrevented &&
    !document.querySelector("dialog[open]") &&
    !options.querySelector("select:open")
  ) {
    event.preventDefault();
    settings(false, true);
  }
  if (event.defaultPrevented || element("terminal-screen").contains(event.target as Node)) return;
  if (
    document.querySelector("dialog[open]") ||
    event.altKey ||
    (api.isMac ? !event.metaKey : !event.ctrlKey && !event.metaKey)
  )
    return;
  const key = event.key.toLowerCase();
  if (event.shiftKey) {
    if (key === "p") {
      event.preventDefault();
      if (!event.repeat) search.actions();
    }
    return;
  }
  if (["n", "o", "k", "b", ","].includes(key)) event.preventDefault();
  if (key === ",") preferencesView.open();
  if (key === "n") newChat();
  if (key === "o") choose();
  if (key === "k") search.open();
  if (key === "b") element("sidebar-toggle").click();
});
input.addEventListener("keydown", (event) => {
  if (
    startCruise.hidden &&
    event.key === "@" &&
    !event.isComposing &&
    !event.ctrlKey &&
    desktop.workspace &&
    (input.selectionStart === 0 || /\s/.test(input.value.charAt(input.selectionStart - 1)))
  ) {
    event.preventDefault();
    element("attach").click();
  }
});
stop.onclick = () =>
  void action(async () => {
    if (detail?.status === "running") {
      await api.cancel(detail.id);
      await readDetail();
    }
  });
element("resume").onclick = () =>
  void action(async () => {
    if (detail) {
      await api.resume(detail.id);
      await readDetail();
    }
  });
element("acknowledge").onclick = async () => {
  const id = detail?.id;
  const question =
    detail?.mode === "agent"
      ? t("已核对工作区，并确认上一回合的 Agent 进程都已停止？")
      : t(
          "已核对工作区，并确认停止状态不明的工作流回合没有残留进程？确认后任务保持暂停，需要再点击「继续任务」。",
        );
  if (
    id &&
    (await confirmAction(t("确认已停止"), question, t("确认已停止"))) &&
    detail?.id === id
  ) {
    void action(async () => {
      await api.acknowledge(id);
      await readDetail();
    });
  }
};
api.onNavigate(({ chat, wasWelcome, task }) => {
  const intent = navigationIntent(chat, wasWelcome);
  void api
    .snapshot()
    .then((next) => {
      showSnapshot(next);
      const head = task && next.runs.find((h) => h.conversationId === intent.chat);
      if (head) return openTask(head);
      if (intent.chat) selectChat(intent.chat);
      else if (intent.newChat) newChat();
      focusOpenedWorkspace(wasWelcome && !intent.chat);
    })
    .catch(showError);
});
function runReadingTarget(runId: string) {
  for (const project of desktop.projects) {
    const run = project.runs.find((entry) => entry.id === runId);
    if (run) return { key: readingKey(project.root, run.conversationId), run };
  }
  return undefined;
}
let frame = 0;
let frameRun = "";
function scheduleStreamRender(runId: string) {
  if (frame && frameRun === runId) return;
  if (frame) cancelAnimationFrame(frame);
  frameRun = runId;
  frame = requestAnimationFrame(() => {
    frame = 0;
    frameRun = "";
    const active = detail;
    const key = activeReadingKey();
    if (!active || active.id !== runId || active.status !== "running" || !key) return;
    const state = reading.get(key);
    if (!state?.loaded) return;
    const before = scroll.scrollTop;
    renderLive(active);
    const { changed } = reading.observeContent(
      key,
      contentSignature(active.conversation, active.status, liveText(active)),
    );
    if (changed) reading.contentArrived(key);
    if (state.follow) scrollBottom();
    else {
      scroll.scrollTop = before;
      state.scrollTop = scroll.scrollTop;
      updateJumpButton();
    }
  });
}
api.onRunEvent(({ runId, event, message, seq }) => {
  if (event === "output") {
    if (seq === undefined || streams.append(runId, message, seq) === undefined) return;
    const target = runReadingTarget(runId);
    if (detail?.id === runId && detail.status === "running") scheduleStreamRender(runId);
    else if (target) reading.contentArrived(target.key);
  } else if (event === "result") {
    streams.release(runId);
    if (frame && frameRun === runId) {
      cancelAnimationFrame(frame);
      frame = 0;
      frameRun = "";
    }
    const target = runReadingTarget(runId);
    if (target && detail?.id !== runId) reading.contentArrived(target.key);
    void sync();
    const run = desktop.runs.find((entry) => entry.id === runId);
    if (run && detail?.id !== runId)
      workbench.refreshAfterRun(run.worktree?.root ?? desktop.workspace?.root);
  } else if (
    ["delegate", "delegate-message", "delegate-result", "fallback", "approval"].includes(event)
  ) {
    void sync();
  }
});
const preferencesView = mountSettings(api, {
  editTeam(id) {
    element("cruise-dialog").addEventListener("close", () => preferencesView.teams(), {
      once: true,
    });
    cruiseDialog.create({ task: "", editTeam: true, ...(id && { teamId: id }) });
  },
  get: () => preferences,
  apply: (next) => {
    preferences = next;
    if (setLanguage(next.language, systemLocale)) {
      localizeShell();
      primaryIds = "";
      syncPrimaryOptions();
      navigation();
      updateWelcome();
      workbench.languageChanged();
      quota.languageChanged();
      terminal.languageChanged();
      cruiseDialog.languageChanged();
      lightDialog.languageChanged();
      composeContext.languageChanged();
      if (routingOpen) chatTeam.open();
      if (detail) {
        transcript.clear();
        transcript.render(detail, desktop, activeHead());
        renderLive(detail);
        renderApproval(detail);
      }
    }
    updateSession();
  },
  snapshot: () => desktop,
  selected: () => selected,
  composer: () => drafts.get(selected),
  agent: () =>
    primary.value === "auto" ? (detail?.actualPrimary ?? desktop.coordinator ?? "") : primary.value,
  changeProject: async (change) => {
    if (pending) throw new Error(t("请等当前操作完成后再试。"));
    if (change.root === currentProjectRoot()) {
      if (workbench.hasUnsavedFiles())
        throw new Error(t("请先保存项目中所有未保存的文件，并等待写入完成。"));
      if (composerSend.isSending() || finalizing.size)
        throw new Error(t("正在发送消息，请稍后再试。"));
      await flushDraft({ rethrow: true });
    }
    const next = await api.changeProject(change);
    if (desktop.workspace && !next.workspace) {
      workbench.chat();
      workbench.setQuota(false);
      if (search.isOpen()) search.close(false);
      settings(false);
      notice();
    }
    showSnapshot(next);
  },
  error: showError,
});
if (api.inScenario) {
  await sync();
  void runScenario(api).catch(showError);
} else {
  // Only live projects can receive new runs. The isolated scenario window
  // refreshes on actions and navigation and can be destroyed as soon as it saves.
  void sync();
  window.setInterval(() => void sync(), 1000);
}
