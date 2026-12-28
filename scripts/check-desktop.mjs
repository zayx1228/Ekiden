/** Real desktop IPC, layout, Git and screenshots. No user projects, credentials
 * or providers. Use isolated profiles for all launches, even on Windows. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import electron from "electron";

// Windows GUI executables can exit without forwarding stdout to the runner.
// Require explicit completion of every phase and retain the last checkpoint
// until the parent has diagnosed an error or a blocked native window.
const reportFile = (state) => join(dirname(state), "smoke-status.txt");
function checkpoint(label) {
  writeFileSync(reportFile(process.env.EKIDEN_STATE_DIR), label);
}

if (!process.versions.electron) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-desktop-test-"));
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    EKIDEN_STATE_DIR: join(dir, "library"),
  };
  delete env.EKIDEN_DESKTOP_WORKSPACE;
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    for (const phase of ["record", "restart", "dialogs", "branches"]) {
      if (phase === "dialogs" || phase === "branches") {
        const profile = join(dir, phase);
        const project = join(profile, "Sample project");
        mkdirSync(project, { recursive: true });
        execFileSync("git", ["init", "-q", "-b", "main", project], { windowsHide: true });
        writeFileSync(join(project, "sample.ts"), "export const saved = true;\n");
        env.HOME = env.USERPROFILE = profile;
        env.EKIDEN_STATE_DIR = join(profile, "library");
        env.EKIDEN_DESKTOP_WORKSPACE = project;
        if (phase === "branches") await seedConversation(project, env.EKIDEN_STATE_DIR);
      }
      const report = reportFile(env.EKIDEN_STATE_DIR);
      writeFileSync(report, "starting Electron");
      try {
        execFileSync(electron, [fileURLToPath(import.meta.url), phase], {
          stdio: "inherit",
          env,
          windowsHide: true,
          timeout: 90000,
        });
        assert.equal(readFileSync(report, "utf8"), phase + " complete");
        console.log("Desktop smoke passed", phase);
      } catch (error) {
        console.error("Desktop smoke stopped", phase, "at", readFileSync(report, "utf8"));
        throw error;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
} else {
  const { app, dialog } = electron;
  const profile = dirname(process.env.EKIDEN_STATE_DIR);
  assert(profile === process.env.HOME && profile === process.env.USERPROFILE);
  checkpoint("initializing isolated profile");
  app.setPath("userData", profile);
  app.setPath("documents", profile);
  app.commandLine.appendSwitch("user-data-dir", profile);
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-background-timer-throttling");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.disableHardwareAcceleration();
  app.once("ready", () => checkpoint("application ready"));
  app.getAppPath = () => dirname(import.meta.dirname);
  for (const name of ["showMessageBox", "showMessageBoxSync", "showErrorBox"])
    dialog[name] = () => {
      checkpoint("unexpected system dialog " + name);
      console.error("Unexpected system dialog", name);
      app.exit(1);
    };
  const windows = [];
  const errors = [];
  app.on("browser-window-created", (_event, win) => {
    const page = win.webContents;
    // Simulate Windows omitting the overlay metrics on a hidden replay.
    // The normal stylesheet fallback is 16px. The scenario must reserve its
    // own caption controls while still detecting an intentionally moved button.
    if (process.platform === "win32" && page.isOffscreen()) {
      page.once("did-finish-load", () => {
        void page
          .executeJavaScript(
            `(() => {
          const sheet = Array.from(document.styleSheets).find(s => s.href?.endsWith("/styles.css"));
          sheet.insertRule(".titlebar { padding-right: 16px; }", sheet.cssRules.length);
        })()`,
          )
          .catch((error) => errors.push(error.message));
      });
    }
    // Offscreen playback already owns its paint lifecycle.
    if (!page.isOffscreen()) {
      win.hide();
      win.show = () => {};
      page.setBackgroundThrottling(false);
    }
    windows.push(page);
    const index = windows.length;
    checkpoint("loading window " + index);
    page.once("did-finish-load", () => checkpoint("loaded window " + index));
    page.once("render-process-gone", (_event, info) => {
      checkpoint("renderer stopped " + info.reason);
      app.exit(1);
    });
    page.on("console-message", (info) => {
      if (info.level === "error") errors.push(info.message);
    });
    if (windows.length === 1)
      page.once("did-finish-load", async () => {
        try {
          if (process.argv.at(-1) === "record") await record(page, windows);
          else if (process.argv.at(-1) === "dialogs") await checkDecisions(win);
          else if (process.argv.at(-1) === "branches") await checkBranches(win);
          else await restart(page);
          assert.deepEqual(errors, []);
          checkpoint(process.argv.at(-1) + " complete");
          app.quit();
        } catch (error) {
          checkpoint(
            readFileSync(reportFile(process.env.EKIDEN_STATE_DIR), "utf8") + " · " + error.message,
          );
          console.error(error);
          app.exit(1);
        }
      });
  });
  checkpoint("loading the desktop");
  await import("../dist/desktop/main.js");
}

async function waitFor(label, read) {
  checkpoint(label);
  for (let start = Date.now(); Date.now() - start < 30000;) {
    if (await read()) return;
    await delay(100);
  }
  throw new Error("Not ready: " + label);
}

/** Seed real checkpoints, then send only to our local ACP fixture. */
async function seedConversation(cwd, state) {
  const { Store } = await import("../dist/store.js");
  const { optionsSchema } = await import("../dist/config.js");
  const { workspaceKey } = await import("../dist/workspace.js");
  const command = [
    process.execPath,
    join(import.meta.dirname, "../tests/fixtures/cruise-acp.mjs"),
    "echo-with-followup",
  ];
  const config = {
    agents: { author: { label: "Author", command }, reader: { label: "Reader", command } },
    coordinator: "author",
    roles: { plan: "author", implement: "reader", review: "author" },
    delegates: [],
    fallback: [],
    allowUnknownQuota: true,
  };
  writeFileSync(join(cwd, "ekiden.json"), JSON.stringify(config));
  const store = new Store(state);
  try {
    const workspace = { root: workspaceKey(cwd), fingerprint: "test", head: "", changes: [] };
    store.rememberProject(workspace.root, cwd);
    store.writeTeam({
      name: "Local team",
      members: Object.fromEntries(
        Object.entries(config.roles).map(([role, agent]) => [
          role,
          { agent, model: "", fallbacks: [] },
        ]),
      ),
      acceptance: "",
      madRun: false,
    });
    let chat, parent;
    for (let index = 1; index <= 33; index++) {
      const options = optionsSchema.parse({
        mode: "agent",
        config,
        agent: index === 2 ? "author" : "reader",
        collaboration: "solo",
      });
      const run = store.create(
        cwd,
        workspace,
        "Question " + index,
        options,
        chat ? { id: chat, parent, title: "Question 1" } : undefined,
        parent,
      );
      chat ??= run.id;
      parent = run.id;
      run.activeAgent = options.agent;
      run.answer = "Answer " + index;
      if (index === 2 || index === 33) run.prediction = "请再检查一下键盘导航和屏幕阅读器的表现。";
      run.status = "succeeded";
      store.save(run);
      store.release(run);
    }
  } finally {
    store.close();
  }
}

async function checkBranches(win) {
  // Opening model settings requests a catalog for every installed CLI. Keep
  // the real renderer and forms, but never probe the host's subscriptions.
  electron.ipcMain.removeHandler("desktop:quotas");
  electron.ipcMain.handle("desktop:quotas", () => ({ checkedAt: Date.now(), probes: {} }));
  const page = win.webContents;
  const run = (code) =>
    page.executeJavaScript(
      "(async()=>{const q=s=>document.querySelector(s), all=s=>Array.from(document.querySelectorAll(s)), api=window.ekiden;" +
        code +
        "})()",
    );
  const ready = (condition) => waitFor(condition, () => run("return " + condition));
  await ready("!!q('.chat-row[data-chat]')");
  await run(
    "await api.updatePreferences({language:'zh-CN',theme:'light'});q('.chat-row[data-chat]').click()",
  );
  await ready("!!q('.earlier-turns') && !q('#task').disabled");
  await ready("!q('#composer-prediction').hidden");
  await run("q('#open-settings').click()");
  await ready("q('#preferences-dialog').open && q('#settings-predictions').value==='inline'");
  const predictionMode = (value) =>
    run(
      "const p=q('#settings-predictions');p.value='" +
        value +
        "';p.dispatchEvent(new Event('change'))",
    );
  await predictionMode("off");
  await ready("!q('#settings-predictions').disabled && q('#composer-prediction').hidden");
  await predictionMode("inline");
  await ready("!q('#settings-predictions').disabled && !q('#composer-prediction').hidden");
  await run("q('[data-section=privacy]').click();q('#diagnostics summary').click()");
  await ready("!q('#copy-diagnostics').disabled");
  const diagnostics = await run("return q('#diagnostic-preview').textContent");
  assert.match(diagnostics, /最近任务 · 已完成/);
  assert.doesNotMatch(
    diagnostics,
    /Question|Answer|Sample project|Local team|reader|author|键盘导航/i,
  );
  const projected = await run("return api.diagnostics()");
  assert.deepEqual(projected.run, {
    autopilot: false,
    phase: "agent",
    status: "succeeded",
    verification: "pending",
    attempts: 0,
    uncertain: false,
  });
  await run("q('#close-settings').click()");
  const preview = await run("return q('#prediction-text').textContent");
  assert.match(preview, /键盘导航/);
  assert(await run("return q('#run-button').disabled && q('#task').value===''"));
  await run("const p=q('#primary-agent');p.value='author';p.dispatchEvent(new Event('change'))");
  await ready("q('#primary-agent').value==='author' && !q('#composer-prediction').hidden");
  const key = (options) =>
    run(
      "return q('#task').dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,cancelable:true," +
        options +
        "}))",
    );
  assert(await key("key:'Tab',shiftKey:true"));
  assert(await key("key:'Tab',isComposing:true"));
  assert.equal(await run("return q('#task').value"), "");
  assert.equal(await key("key:'Tab'"), false);
  assert.equal(await run("return q('#task').value"), preview);
  assert(
    await run(
      "return q('#composer-prediction').hidden && q('#task').selectionStart===q('#task').value.length",
    ),
  );
  assert.equal(await run("return (await api.snapshot()).runs.length"), 1);
  await run("const p=q('#primary-agent');p.value='reader';p.dispatchEvent(new Event('change'))");
  assert.equal(await run("return all('.fork-chat').length"), 30);
  await run("q('.earlier-turns').click()");
  await ready("all('.fork-chat').length===33");
  assert.equal(await run("return q('.fork-chat').ariaLabel"), "从此处分支");
  await run(
    "q('#task').value='original draft'; q('#task').dispatchEvent(new Event('input'));all('.fork-chat')[1].click()",
  );
  await ready("!!q('.fork-origin') && !q('#task').disabled");
  assert.deepEqual(await run("return all('.turn-user').map(x=>x.textContent)"), [
    "Question 1",
    "Question 2",
  ]);
  assert.equal(await run("return q('#task').value"), "");
  assert.equal(await run("return q('#primary-agent').value"), "author");
  assert(await run("return q('#composer-prediction').hidden"), "No inherited preview in a branch");
  assert(await run("return document.activeElement===q('#task')"), "Focus the new branch composer");
  assert.equal(await run("return (await api.snapshot()).runs.length"), 2);
  // A preview can be redacted locally. This test never writes to the host clipboard.
  const previewChat = async () => {
    await run("q('#chat-actions').click();q('#copy-chat').click()");
    await ready("!!q('.chat-copy[open] textarea')");
    const text = await run("return q('.chat-copy textarea').value");
    await run(
      "q('.chat-copy textarea').value='edited preview';q('.chat-copy footer button').click()",
    );
    await ready("!q('.chat-copy')");
    return text;
  };
  const branchText = await previewChat();
  assert.match(branchText, /Answer 2/);
  assert.doesNotMatch(branchText, /Answer 3|Question 3|original draft|键盘导航/);
  await run("q('.fork-origin button').click()");
  await ready("!!q('.earlier-turns') && q('#task').value==='original draft'");
  const fullText = await previewChat();
  assert.match(fullText, /Answer 1\b/);
  assert.match(fullText, /Answer 33/);
  assert.doesNotMatch(fullText, /original draft|edited preview|键盘导航/);
  assert(await run("return !!q('.earlier-turns') && q('#task').value==='original draft'"));
  await run("q('.chat-row[data-chat][aria-current=false]').click()");
  await ready("!!q('.fork-origin') && !q('#task').disabled");
  await run("await api.updatePreferences({language:'en',theme:'dark'})");
  win.setContentSize(900, 710);
  await ready("q('.fork-chat')?.ariaLabel==='Branch from here' && innerWidth<=950");
  await ready("q('#task-title').textContent.includes('Branch · Question 2')");
  await ready("all('.turn-agent header,.fork-origin').every(el=>el.scrollWidth<=el.clientWidth+1)");
  await run(
    "const p=q('#primary-agent'); p.value='reader'; p.dispatchEvent(new Event('change'));q('#task').value='Try a different solution';q('#task').dispatchEvent(new Event('input'))",
  );
  assert.equal(await run("return q('#primary-agent').value"), "reader");
  await ready("!q('#run-button').disabled");
  await run("q('#run-button').click()");
  await ready("all('.turn').length===3 && !!q('.turn:last-child .fork-chat')");
  // This adapter echoes its actual input. Checking the rendered list alone
  // would miss a future message accidentally included in the provider prompt.
  const latestTurn = () =>
    run(
      "const chat=q('.chat-row[aria-current=true]').dataset.chat; const head=(await api.snapshot()).runs.find(row=>row.conversationId===chat); return (await api.task(head.id)).conversation.at(-1)",
    );
  const delivered = await latestTurn();
  assert.equal(delivered.actualPrimary, "reader");
  assert.match(delivered.answer, /"historyTurns":2/);
  assert.match(delivered.answer, /Question 1/);
  assert.match(delivered.answer, /Answer 2/);
  assert.match(delivered.answer, /Try a different solution/);
  assert.doesNotMatch(
    delivered.answer,
    /键盘导航|original draft|(?:Question|Answer) (?:[3-9]|[1-9]\d)\b/,
  );
  assert.deepEqual(await run("return all('.turn-user').map(x=>x.textContent)"), [
    "Question 1",
    "Question 2",
    "Try a different solution",
  ]);
  assert.equal(await run("return (await api.snapshot()).runs.length"), 2);
  await ready("!q('#composer-prediction').hidden && !q('#task').disabled");
  assert.equal(await run("return q('#prediction-text').textContent"), "Compare the two solutions");
  assert.doesNotMatch(delivered.answer, /Compare the two solutions/);
  assert.equal(await key("key:'Escape'"), false);
  assert(
    await run(
      "return q('#composer-prediction').hidden && !q('#task').value && q('#run-button').disabled",
    ),
  );
  await checkRouting(run, ready, latestTurn);
  await checkSuggestions(run, ready);
  checkpoint("keyboard search and command routing");
  const shortcut = (key, shift = false) =>
    run(
      "document.dispatchEvent(new KeyboardEvent('keydown',{key:'" +
        key +
        "',ctrlKey:true,metaKey:true,shiftKey:" +
        shift +
        ",bubbles:true,cancelable:true}))",
    );
  const query = (value) =>
    run(
      "const f=q('#chat-filter');f.value=" +
        JSON.stringify(value) +
        ";f.dispatchEvent(new Event('input'))",
    );
  const enter = (extra = "") =>
    run(
      "q('#chat-filter').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true," +
        extra +
        "}))",
    );
  await shortcut("p", true);
  await query("skills");
  await ready("q('#search-results [data-search-selected]')?.textContent==='Ekiden Skills'");
  await enter("isComposing:true");
  assert(await run("return !q('#preferences-dialog').open"));
  await enter();
  await ready("q('#preferences-dialog').open && !q('#settings-skills').hidden");
  await run("q('#close-settings').click()");
  await shortcut("k");
  await run("q('#search-scopes button:nth-child(2)').click()");
  await query("Answer 2");
  await query("Answer 3");
  await ready(
    "q('#search-results [data-search-selected]')?.textContent.includes('Answer 33') === true",
  );
  assert(
    await run("return !all('#search-results button').some(b=>b.textContent.includes('Answer 2'))"),
  );
  assert(
    await run(
      "return all('#search-scopes button,#search-results button').every(el=>el.scrollWidth<=el.clientWidth+1)",
    ),
  );
  await run(
    "q('#chat-filter').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}))",
  );
  await ready("q('#search-results [data-search-selected]')?.textContent.includes('Answer 32')");
  await ready("all('#search-results button').length===5");
  // Change the search snapshot behind the renderer. The next poll must
  // refresh the title without forgetting which turn the keyboard selected.
  await run(`
    const project=(await api.snapshot()).projects.find(p=>p.current);
    const source=project.runs.find(r=>r.conversationTitle==='Question 1');
    await api.changeChat({root:project.root,chat:source.conversationId,change:{title:'Updated source'}});`);
  await ready("q('#search-results button')?.textContent.includes('Updated source')");
  assert.equal(
    await run("return q('#search-results [data-search-selected] small')?.textContent"),
    "Answer 32",
    "Refreshing message hits must preserve keyboard navigation",
  );
  await query("Answer 32");
  await ready(
    "all('#search-results button').length===1 && q('#search-results small')?.textContent==='Answer 32'",
  );
  await query("Answer 3");
  await ready("all('#search-results button').length===5");
  assert.equal(
    await run("return q('#search-results [data-search-selected] small')?.textContent"),
    "Answer 33",
  );
  await run("q('#search-results button:last-of-type').click()");
  await ready("q('.turn-agent[data-match]')?.textContent.includes('Answer 3')");
  assert(
    await run(
      "return all('.turn').length===33 && q('#chat-filter').hidden && q('#task').value==='original draft'",
    ),
  );
}

async function checkRouting(run, ready, latestTurn) {
  checkpoint("routing preferences and model settings");
  const open = async () => {
    await run("q('#routing-button').click()");
    await ready("q('#routing-options').matches(':popover-open') && !q('#routing-roles').hidden");
  };
  const pick = (id, value) =>
    run(`const field=q('#${id}');
      if (field.disabled || !field.checkVisibility()) throw new Error('Unavailable: '+field.id);
      field.focus(); field.value=${JSON.stringify(value)};
      field.dispatchEvent(new Event('change',{bubbles:true}))`);
  const roles = (prefix) =>
    run(`return ['plan','implement','review'].map(role=>q('#${prefix}-'+role).value)`);
  await run("q('#new-task').click()");
  await ready("!q('#task').disabled && q('#primary-agent').value==='auto' && !q('#task').value");
  await open();
  const defaults = ["author", "reader", "author"];
  assert.deepEqual(await roles("routing"), defaults);
  assert(await run("return q('input[name=routing]:checked').form===null"));
  // Hidden windows can change activeElement without delivering focusin.
  // Send it only if the composer actually received focus outside the popup.
  await run(`const task=q('#task');task.focus();
    if(document.activeElement===task && !document.hasFocus() && !q('#routing-options').hidden)
      task.dispatchEvent(new FocusEvent("focusin",{bubbles:true}));`);
  await ready("q('#routing-options').hidden && document.activeElement===q('#task')");
  await open();
  await ready("!q('#chat-team').hidden && q('#chat-team-picker').options.length===2");
  await pick("chat-team-picker", await run("return q('#chat-team-picker').options[1].value"));
  assert(
    await run(
      "return q('#routing-single').hidden && q('#routing-roles').hidden && q('#routing-models').hidden",
    ),
  );
  await pick("chat-team-picker", "");
  await pick("routing-plan", "reader");
  await pick("routing-implement", "author");
  await pick("routing-review", "reader");
  await run("q('#routing-models').click()");
  await ready("q('#model-dialog').open && !q('#model-project-default').checked");
  assert.deepEqual(await roles("role"), ["reader", "author", "reader"]);
  await pick("role-plan", "author");
  await pick("role-implement", "reader");
  await pick("role-review", "author");
  await run("q('#apply-models').click()");
  await ready("!q('#model-dialog').open");
  await open();
  assert.deepEqual(await roles("routing"), defaults);
  await run("q('input[name=routing][value=solo]').click()");
  assert(await run("return q('#routing-roles').hidden && !q('#routing-single').hidden"));
  await pick("routing-primary", "author");
  assert.equal(await run("return q('#primary-agent').value"), "author");
  await run("q('input[name=routing][value=auto]').click()");
  assert(await run("return q('#routing-roles').hidden && q('#routing-primary').value==='author'"));
  await pick("routing-primary", "auto");
  assert(
    await run(
      "return document.activeElement===q('#routing-plan') && q('#primary-agent').value==='auto'",
    ),
  );
  assert.deepEqual(await roles("routing"), defaults);
  await pick("routing-review", "reader");
  await run(
    "q('#routing-button').click();q('#task').value='Read-only review of sample.ts';q('#task').dispatchEvent(new Event('input'))",
  );
  await ready("!q('#run-button').disabled");
  await run("q('#run-button').click()");
  await ready("all('.turn').length===1 && !!q('.turn .fork-chat')");
  const reply = await latestTurn();
  assert.equal(reply.actualPrimary, "reader");
  assert.equal(reply.routing.automatic, true);
  assert.equal(reply.routing.taskType, "review");
  assert.match(reply.answer, /Read-only review of sample\.ts/);
  assert.equal(await run("return all('.reply-actions button').length"), 1);
  await run("q('.turn-agent header [aria-haspopup=menu]').click()");
  const menu = await run("return q('.turn-agent .action-menu').textContent");
  assert.match(menu, /Read-only review|只读复核/);
  assert.match(menu, /Choose recipient|选择接手者/);
  await run("q('.turn-agent .action-menu').hidePopover()");
  await run("q('[data-intent=discuss]').click();q('#routing-button').click()");
  assert(await run("return q('#routing-roles').hidden && !q('#routing-single').hidden"));
  await pick("routing-primary", "author");
  await run("q('#routing-button').click();q('.reply-actions button').click()");
  const quoted =
    "!q('#task-reference').hidden && q('#task-reference-body').value.includes('sample.ts')";
  await ready("q('[data-intent=deliver]').ariaPressed==='true' && " + quoted);
  assert(await run("return !q('.reply-actions').getClientRects().length"));
  assert(
    await run(
      "return !q('#task').value && !q('#run-button').disabled && q('#primary-agent').value==='auto'",
    ),
  );
  await run(`
    q('#task').value='Keep keyboard navigation.';
    q('#task').dispatchEvent(new Event('input'));
    q('#task-reference summary').click();
    q('#task-reference-body').value='Update sample.ts';
    q('#task-reference-body').dispatchEvent(new Event('input'));
    q('[data-intent=discuss]').click();
  `);
  assert(
    await run(
      "return q('#task-reference').hidden && q('#task').value==='Keep keyboard navigation.'",
    ),
  );
  assert.equal(await run("return q('#primary-agent').value"), "author");
  await run("q('[data-intent=deliver]').click()");
  assert.equal(await run("return q('#primary-agent').value"), "auto");
  assert(
    await run(
      "return q('#task-reference-body').value==='Update sample.ts' && !q('#task-reference').hidden",
    ),
  );
  await run("q('#remove-task-reference').click()");
  assert(
    await run("return !q('#quote-plan').hidden && q('#task').value==='Keep keyboard navigation.'"),
  );
  await run("q('#quote-plan').click()");
  await ready(quoted);
  assert.equal(await run("return q('#primary-agent').value"), "auto");
  await run("q('#remove-task-reference').click()");
  await pick("primary-agent", "reader");
  await run("q('#quote-plan').click()");
  await ready(quoted);
  assert.equal(await run("return q('#primary-agent').value"), "reader");
  await run("q('[data-intent=discuss]').click()");
  assert.equal(await run("return q('#primary-agent').value"), "author");
  await run("q('[data-intent=deliver]').click()");
  assert.equal(await run("return q('#primary-agent').value"), "reader");
  await run("q('#remove-task-reference').click()");
  await run("q('#task').value='';q('#task').dispatchEvent(new Event('input'))");
  await run("q('#new-task').click()");
  await open();
  assert.deepEqual(
    await roles("routing"),
    defaults,
    "Chat preferences must not change project defaults",
  );
  await run("q('#routing-button').click()");
}

async function checkSuggestions(run, ready) {
  const { Store } = await import("../dist/store.js");
  const { optionsSchema } = await import("../dist/config.js");
  const { workspaceKey } = await import("../dist/workspace.js");
  const store = new Store(process.env.EKIDEN_STATE_DIR);
  const cwd = process.env.EKIDEN_DESKTOP_WORKSPACE;
  const id = "check-suggestions";
  const start = (round, head) =>
    store.create(
      cwd,
      { root: workspaceKey(cwd), fingerprint: "fixture", head, changes: [] },
      "Improve keyboard accessibility",
      optionsSchema.parse({ mode: "workflow", config: {}, review: "always" }),
      undefined,
      undefined,
      {
        id,
        round,
        deadline: Date.now() + 3600000,
        maxRounds: 5,
        completedRounds: round - 1,
        commits: round - 1,
        failures: 0,
        branch: "refs/heads/main",
        limitedPools: [],
      },
    );
  let second;
  try {
    const first = start(1, "a".repeat(40));
    first.status = "succeeded";
    first.phase = "done";
    first.autopilot.commit = "b".repeat(40);
    first.autopilot.discoveries = [
      {
        role: "review",
        agent: "Codex",
        objective: "Restore keyboard focus after opening a file",
        evidence: "Closing the viewer leaves focus on the document body.",
        acceptanceCriteria: ["Focus returns to the file list"],
        files: ["sample.ts"],
      },
    ];
    store.checkpoint(first, { id: "test-commit", phase: "commit", state: "succeeded" });
    store.release(first);
    second = start(2, first.autopilot.commit);
    await run("q('#view-cruises').click()");
    await ready("!!q('#cruise-rows .cruise-record')");
    await run("q('#cruise-rows .cruise-record').click()");
    await ready("!!q('#cruise-inbox .next-preview') && !q('#cruise-inbox').hidden");
    await run("q('#note-summary').click(); q('#note-summary').scrollIntoView({block:'center'})");
    await ready("!!q('#note-list button[aria-pressed=false]')");
    assert.equal(await run("return q('#cruise-history-heading').textContent"), "Round history");
    assert.match(await run("return q('#note-list').textContent"), /Codex/);
    assert.match(await run("return q('#note-list').textContent"), /document body/);
    assert(
      await run(
        "return all('#note-summary,#note-list li').every(el=>el.scrollWidth<=el.clientWidth+1)",
      ),
    );
    await run("const pin=q('#note-list button[aria-pressed=false]');pin.focus();pin.click()");
    await ready("!!q('#note-list button[aria-pressed=true]')");
    assert(store.inbox(id).suggestions[0].pinned);
    assert(await run("return document.activeElement===q('#note-list button[aria-pressed=true]')"));
    await run("q('#note-list button:last-child').click()");
    await ready("!!q('#note-list .on-hold') && !q('#note-summary .next-preview')");
    assert(store.inbox(id).suggestions[0].held);
    await run("q('#note-list .on-hold button').click()");
    await ready("!!q('#note-summary .next-preview') && !q('#note-list .on-hold')");
    assert(!store.inbox(id).suggestions[0].held);
    await run("q('#cruise-close').click()");
  } finally {
    if (second) store.release(second);
    store.close();
  }
}

/** Use the path chosen by the real IPC handler. Loading a file from disk
 * catches missing fonts, absolute URLs and JS that works only on HTTP. */
async function checkOfflineGuide(index) {
  const viewer = new electron.BrowserWindow({
    show: false,
    width: 390,
    height: 844,
    useContentSize: true,
    enableLargerThanScreen: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: "guide-test",
    },
  });
  const page = viewer.webContents;
  const remote = [];
  page.session.webRequest.onBeforeRequest((request, reply) => {
    const cancel = !request.url.startsWith("file:");
    if (cancel) remote.push(new URL(request.url).protocol);
    reply({ cancel });
  });
  const read = (code) =>
    page.executeJavaScript("(async()=>{const q=sel=>document.querySelector(sel);" + code + "})()");
  const checkFit = async () => {
    assert.equal(
      await read(
        "await document.fonts.ready;return document.documentElement.scrollWidth<=innerWidth",
      ),
      true,
    );
    assert.equal(await read("return (await document.fonts.load('16px Inter')).length>0"), true);
  };
  const checkNavigation = async (selector) => {
    const state = await read(`
      const menu=q(${JSON.stringify(selector)});
      const toggle=menu.querySelector('summary');
      toggle.click();
      const link=menu.querySelector("a");
      link.focus();
      // Hidden windows can update activeElement without emitting focusin.
      if(!document.hasFocus()) link.dispatchEvent(new FocusEvent("focusin",{bubbles:true}));
      const canFollow=menu.open && document.activeElement===link && link.getClientRects().length>0;
      link.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      return [canFollow,!menu.open,document.activeElement===toggle];`);
    assert.deepEqual(state, [true, true, true], "Open, reach a link and dismiss " + selector);
  };
  try {
    await viewer.loadFile(index);
    await checkFit();
    await checkNavigation(".mobile-menu");
    assert.equal(await read("return document.documentElement.lang"), "zh-CN");
    assert.equal(await read("return typeof window.ekiden"), "undefined");
    assert.equal(await read("return q('.tour [aria-selected=true]').id"), "tab-autopilot");
    assert.equal(
      await read("const img=q('.hero .landscape');return img.complete && img.naturalWidth > 0"),
      true,
      "The relay illustration decodes offline",
    );
    const recommended = { win32: "win", darwin: "mac", linux: "source" }[process.platform];
    if (recommended)
      assert.equal(
        await read(
          "return q('.platforms small:not([hidden])').parentElement.parentElement.dataset.platform",
        ),
        recommended,
      );
    const files = await read(
      "return Array.from(document.querySelectorAll('.platforms a'),a=>new URL(a.href).pathname.split('/').pop())",
    );
    assert.deepEqual(files, [
      "Ekiden-windows-x64-setup.exe",
      "Ekiden-windows-x64.zip",
      "Ekiden-macos-arm64.zip",
      "README.zh-CN.html",
    ]);
    // Exercise both handoff entry points and all three recordings and ensure closing the modal stops playback.
    for (const [selector, filename] of [
      [".hero", "handoff.gif"],
      ["#panel-autopilot", "autopilot.gif"],
      ["#panel-chats", "handoff.gif"],
      [".relay", "failover.gif"],
    ]) {
      if (selector === "#panel-chats") {
        assert.equal(
          await read(
            "q('#tab-autopilot').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight'}));return !q('#panel-chats').hidden",
          ),
          true,
        );
        await read("q('#panel-chats img').loading='eager'");
        await waitFor("bundled conversation preview", () =>
          read("const img=q('#panel-chats img');return img.complete && img.naturalWidth > 0"),
        );
        const [src, href] = await read(
          "const link=q('#panel-chats .app-frame');return [link.querySelector('img').currentSrc,link.href]",
        );
        assert.match(src, /\/previews\/branch-zh-CN-[\da-f]+-\d+\.webp$/);
        assert.match(href, /\/docs\/assets\/branch-zh-CN\.png$/);
      }
      await read(`q('${selector} [data-demo]').click()`);
      await waitFor("bundled " + filename, () =>
        read(
          `const img=q('.player img');return q('.player').open&&img.src.endsWith('/${filename}')&&img.complete&&img.naturalWidth>0`,
        ),
      );
      const close =
        filename === "autopilot.gif"
          ? "q('.player button').click()"
          : filename === "handoff.gif"
            ? "q('.player').requestClose()"
            : "q('.player').click()";
      assert.equal(
        await read(`${close};return !q('.player').open && !q('.player img').hasAttribute('src')`),
        true,
        "Stop immediately on dismissal of " + filename,
      );
    }
    await read("q('#tab-git').click()");
    // Hidden windows may never intersect a lazy image or schedule a paint for decode().
    await read("const img=q('#panel-git img');img.loading='eager';img.scrollIntoView()");
    await waitFor("bundled Git review image", () =>
      read(
        "const img=q('#panel-git img');return img.complete && img.naturalWidth>0 && img.currentSrc.endsWith('.webp')",
      ),
    );
    assert.equal(
      await read(
        "q('#tab-skills').click();return !q('#panel-skills').hidden && q('#panel-git').hidden",
      ),
      true,
    );
    for (const [i, label] of ["Codex A", "Codex B", "ZCode"].entries()) {
      assert.equal(
        await read(
          `document.querySelectorAll('.account-demo input')[${i}].click(); return q('.queue [data-state=current] strong').textContent`,
        ),
        label,
      );
    }
    const url = await read("return q('.product-menu a[href*=COMPATIBILITY]').href");
    assert(url.startsWith("file:"));
    await viewer.loadURL(url);
    await checkFit();
    const english = await read("return q('.language').href");
    assert(english.startsWith("file:") && english.endsWith("COMPATIBILITY.html"));
    viewer.setContentSize(1120, 780);
    await viewer.loadURL(english);
    await checkFit();
    await checkNavigation(".product-menu");
    const filtered = await read(`const input=q('.guide-menu input');input.value='branch';
      input.dispatchEvent(new Event('input'));
      return Array.from(document.querySelectorAll('.topics-list a:not([hidden])'),a=>a.getAttribute('href'))`);
    assert(filtered.some((target) => target.endsWith("guide/branching.html")));
    assert(!filtered.some((target) => target.endsWith("PRIVACY.html")));
    const search = await read(`
      const input=q('.guide-menu input');
      const status=()=>q('.guide-menu [role=status]').textContent;
      document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'/',bubbles:true}));
      const found=status();
      input.value='unlikely-to-match-any-topic-42';
      input.dispatchEvent(new Event('input'));
      const empty=status();
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      return [found,empty,status(),document.activeElement===input];
    `);
    assert.deepEqual(search, [
      filtered.length + " matching topic" + (filtered.length === 1 ? "" : "s"),
      "No matching topics.",
      "",
      true,
    ]);
    const install = await read("return q('.guide-menu a[href$=\"/CLI.html\"]').href");
    await viewer.loadURL(install);
    assert.deepEqual(
      await read(`
      Object.defineProperty(navigator,"clipboard",{value:{writeText:async()=>{throw Error('denied')}}});
      const block=document.querySelectorAll(".prose pre")[1];
      const button=block.nextElementSibling;
      await button.onclick();
      return [window.getSelection().toString().trimEnd()===block.textContent.trimEnd(),button.textContent];
    `),
      [true, "Copy selection"],
    );
    assert.deepEqual(remote, []);
  } finally {
    viewer.destroy();
  }
}

/** Isolated, real project window. No OS file chooser or recycle bin access. */
async function checkDecisions(win) {
  const { app, dialog, shell } = electron;
  const page = win.webContents;
  const root = process.env.EKIDEN_DESKTOP_WORKSPACE;
  const source = join(root, "sample.ts");
  const original = readFileSync(source, "utf8");
  let trashed;
  shell.trashItem = async (path) => {
    trashed = path;
  };
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
  const run = (code) =>
    page.executeJavaScript(
      "(async()=>{const q=s=>document.querySelector(s), api=window.ekiden;" + code + "})()",
    );
  const ready = (condition) => waitFor(condition, () => run("return " + condition));
  const click = async (selector) => {
    const query = "q(" + JSON.stringify(selector) + ")";
    await ready(query + "?.getClientRects().length && !" + query + ".disabled");
    await run("const target=" + query + ";target.focus();target.click()");
  };
  const prompt = async (expected) => {
    await ready("!!q('dialog.decision[open]')");
    assert.equal(await run("return q('#decision-title').textContent"), expected);
    assert(await run("return document.activeElement === q('.decision footer button')"));
    assert(await run("return q('.decision').getAttribute('role') === 'alertdialog'"));
  };
  const dismissed = () => ready("!q('.decision')");
  page.debugger.attach("1.3");
  const key = async (key, code) => {
    for (const type of ["keyDown", "keyUp"])
      await page.debugger.sendCommand("Input.dispatchKeyEvent", {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: code,
        nativeVirtualKeyCode: code,
        ...(key === "Enter" && type === "keyDown" && { text: "\r" }),
      });
  };
  await ready("!!q('.project-more')");
  await run("await api.updatePreferences({language:'zh-CN',theme:'light'})");
  await click(".project-more");
  await click("#remove-project");
  await prompt("从 Ekiden 移除「Sample project」？");
  assert.equal(await run("return q('#decision-path').textContent"), root);
  await key("Enter", 13);
  await dismissed();
  assert(await run("return !!(await api.snapshot()).workspace"));

  await click("#open-settings");
  await click("[data-section=about]");
  await ready("!!q('#build-id').textContent && !!q('#build-notes li')");
  const version = JSON.parse(
    readFileSync(join(import.meta.dirname, "../package.json"), "utf8"),
  ).version;
  assert.match(
    await run("return q('#build-id').textContent"),
    new RegExp("^v" + version.replaceAll(".", "\\.")),
  );
  const { notes } = JSON.parse(
    readFileSync(join(import.meta.dirname, "../dist/desktop/build.json"), "utf8"),
  );
  const firstNote = (language) =>
    ready("q('#build-notes li')?.textContent===" + JSON.stringify(notes[language][0]));
  await firstNote("zh-CN");
  let copied;
  electron.clipboard.writeText = (text) => {
    copied = text;
  };
  await click("#copy-version");
  assert.equal(copied, "Ekiden " + (await run("return q('#build-id').textContent")));
  let opened;
  shell.openPath = async (path) => {
    opened = path;
    return "";
  };
  await click("[data-resource=manual]");
  await waitFor("bundled Chinese guide", () => opened?.endsWith("index.zh-CN.html"));
  assert(existsSync(opened));
  await checkOfflineGuide(opened);
  await click("[data-section=privacy]");
  await ready("!!q('#database-size').textContent");
  const versionOnly = copied;
  await run("q('#preferences-dialog').style.width='540px'; q('#diagnostics summary').focus()");
  await key("Enter", 13);
  await ready("q('#diagnostics').open && !q('#copy-diagnostics').disabled");
  assert(await run("return document.activeElement === q('#diagnostics summary')"));
  assert.equal(copied, versionOnly);
  const preview = await run("return q('#diagnostic-preview').textContent");
  assert(preview.includes("Ekiden " + version) && preview.includes("暂无可用的任务记录"));
  assert(!preview.includes("Sample project") && !preview.includes(process.env.EKIDEN_STATE_DIR));
  await key("Tab", 9);
  assert(await run("return document.activeElement === q('#copy-diagnostics')"));
  await key("Enter", 13);
  await ready("q('#diagnostic-status').textContent==='已复制'");
  assert.equal(copied, preview);
  assert.equal(await run("return q('#state-location').textContent"), process.env.EKIDEN_STATE_DIR);
  assert.equal(
    await run("return q('#settings-privacy').scrollWidth<=q('#settings-privacy').clientWidth"),
    true,
  );
  await run("await api.updatePreferences({language:'en',theme:'dark'})");
  await ready("q('#settings-privacy h2').textContent==='Privacy & security'");
  await ready("q('#diagnostic-preview').textContent.includes('No task record')");
  assert.equal(copied, preview);
  assert(
    await run("return q('#diagnostic-preview').scrollWidth<=q('#diagnostic-preview').clientWidth"),
  );
  await click("#copy-diagnostics");
  await ready("q('#diagnostic-status').textContent==='Copied'");
  assert.equal(copied, await run("return q('#diagnostic-preview').textContent"));
  await run("q('#preferences-dialog').style.removeProperty('width')");
  await click("[data-section=about]");
  await ready("!q('#diagnostics').open && !q('#diagnostic-preview').textContent");
  await firstNote("en");
  await run("await api.updatePreferences({language:'zh-CN',theme:'light'})");
  await firstNote("zh-CN");
  await click("[data-section=projects]");
  await click("[data-action=archive-sample]");
  await ready("!!q('[data-action=restore-sample]')");
  await click("#settings-project-list .remove-item");
  await prompt("从 Ekiden 移除「Sample project」？");
  await key("Escape", 27);
  await dismissed();
  assert(
    await run(
      "return q('#preferences-dialog').open && document.activeElement === q('#settings-project-list .remove-item')",
    ),
  );
  await run("await api.updatePreferences({language:'en',theme:'dark'})");
  await click("#settings-project-list .remove-item");
  await prompt("Remove “Sample project” from Ekiden?");
  await click(".decision header button");
  await dismissed();
  await click("#settings-project-list .remove-item");
  await click(".decision .danger");
  await dismissed();
  await ready("!q('#settings-project-list .remove-item')");
  assert.equal(readFileSync(source, "utf8"), original);
  await click("#close-settings");
  await click("#new-project-welcome");
  await click("#create-project");
  await ready("!!q('#field-validation')");
  assert(
    await run(
      "return document.activeElement === q('#project-name') && q('#project-name').ariaInvalid==='true'",
    ),
  );
  await click("#cancel-project");
  await ready("!q('#field-validation')");
  await click("#pick-workspace");
  await ready("!!q('.project-more')");
  await click("#nav-files");
  await ready("!!q('[data-file=\"sample.ts\"]')");
  await run(
    "q('[data-file=\"sample.ts\"]').focus();q('[data-file=\"sample.ts\"]').dispatchEvent(new KeyboardEvent('keydown',{key:api.isMac?'Backspace':'Delete',metaKey:api.isMac,bubbles:true,cancelable:true}))",
  );
  await prompt(
    process.platform === "darwin"
      ? "Move this file to the Trash?"
      : "Move this file to the Recycle Bin?",
  );
  await click(".decision .danger");
  assert(await run("return !!q('.decision[open]')"), "A synthetic click must not authorize trash");
  await key("Escape", 27);
  await dismissed();
  await ready("!q('#file-tree[aria-busy]')");
  assert.equal(trashed, undefined);
  await click('[data-file="sample.ts"]');
  await ready("!!q('#file-panel .cm-content')");
  await run("q('#file-panel .cm-content').focus()");
  await page.debugger.sendCommand("Input.insertText", { text: "unsaved" });
  await ready("!!q('#file-tabs [data-dirty=true]')");
  await click("#refresh-preview");
  await prompt("Discard edits and reload?");
  await key("Escape", 27);
  await dismissed();
  app.quit();
  await prompt("Discard changes and close this window?");
  await key("Escape", 27);
  await dismissed();
  assert(await run("return !!q('#file-tabs [data-dirty=true]')"));
  await run("await api.changeScenario({action:'remove',id:crypto.randomUUID()})");
  await click("#refresh-preview");
  await click(".decision .danger");
  await dismissed();
  await ready("!q('#file-tabs [data-dirty=true]') && !!q('#file-panel .cm-content')");
  assert.equal(readFileSync(source, "utf8"), original);
  page.debugger.detach();
}

async function record(page, windows) {
  // Exercise the real settings form, including its busy state and refreshed list.
  await waitFor("settings", () =>
    page.executeJavaScript("!!document.querySelector('#open-settings')?.onclick"),
  );
  await page.executeJavaScript(`(() => {
    const q = s => document.querySelector(s);
    q("#open-settings").click();
    q("[data-section=acceptance]").click();
    q("#scenario-list > button").click();
    const input = q(".detail-sheet[open] input");
    input.value = "Test project";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    q(".detail-sheet[open] footer button.primary").click();
  })()`);
  await waitFor(
    "recording window",
    () =>
      windows[1] &&
      !windows[1].isLoading() &&
      windows[1].executeJavaScript("!!document.querySelector('.recording-bar')"),
  );
  const demo = windows[1];
  const click = async (selector) => {
    const hit = await demo.executeJavaScript(
      "(() => {const el=document.querySelector(" +
        JSON.stringify(selector) +
        ");" +
        "if(!el || el.disabled) return false;const r=el.getBoundingClientRect();" +
        "if(!el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) return false;" +
        "el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));el.focus();" +
        "if(el.id==='primary-agent'){el.value='opencode';el.dispatchEvent(new Event('change',{bubbles:true}))}" +
        "else el.click();return true})()",
    );
    assert(hit, "Missing, disabled or obscured " + selector);
    if (selector === "#open-settings" || selector === "#close-settings") {
      const valid = await demo.executeJavaScript(
        `matchMedia('(forced-colors:active)').matches || (document.documentElement.hasAttribute('data-pointer-focus') && getComputedStyle(document.activeElement).outlineStyle==='none')`,
      );
      assert(valid, "Pointer focus should not draw a keyboard outline");
    }
  };
  const actions = [
    "#new-project",
    "#create-project",
    "#new-task",
    "#primary-agent",
    "#nav-files",
    '#file-tree [data-file="README.md"]',
    "#nav-files",
    "#open-settings",
    '[data-section="projects"]',
    '[data-action="archive-sample"]',
    '[data-action="restore-sample"]',
    "#close-settings",
  ];
  for (const [index, selector] of actions.entries()) {
    await click(selector);
    await waitFor(selector, () =>
      demo.executeJavaScript(
        "document.querySelector('.recording-bar strong').textContent.endsWith(' " +
          (index + 1) +
          "/24') && !document.querySelector('.recording-bar button').disabled",
      ),
    );
  }
  // Save destroys the sending renderer, sometimes before Electron can
  // acknowledge the click. Observe completion from the surviving window.
  let saveError;
  void click(".recording-bar button").catch((error) => {
    if (!demo.isDestroyed()) saveError = error;
  });
  await waitFor("saved replay in settings", () => {
    if (saveError) throw saveError;
    return (
      demo.isDestroyed() &&
      page.executeJavaScript(
        `document.querySelector("#scenario-list .scenario-name")?.textContent === "Test project" &&
        !document.querySelector("#scenario-list > button").disabled`,
      )
    );
  });
  const { Store } = await import("../dist/store.js");
  const store = new Store(process.env.EKIDEN_STATE_DIR);
  try {
    const [row] = store.scenarios();
    const item = store.scenario(row.id);
    if (item.latest.failed) {
      const { step, issue } = item.latest.failed;
      assert.fail("Replay failed at step " + step + " (" + issue + ")");
    }
    for (const result of [item.baseline, item.latest]) {
      assert.equal(result.pictures.length, actions.length);
      assert(
        result.pictures.every((p) => p.startsWith("data:image/jpeg;base64,") && p.length > 1000),
      );
    }
    assert.equal(store.savedProjects().length, 0);
    // A previous build had a control much further right. The next launch
    // must fail the first step and retain the two images for comparison.
    item.id = crypto.randomUUID();
    item.name = "Old layout";
    item.steps[0].box[0] += 160;
    item.latest.build = "previous";
    store.changeScenario(item.id, item);
  } finally {
    store.close();
  }
}
async function restart(page) {
  const read = () => page.executeJavaScript("window.ekiden.scenarios()");
  await waitFor(
    "automatic check after update",
    async () => (await read()).find((r) => r.name === "Old layout")?.latest?.build !== "previous",
  );
  const rows = await read();
  assert.equal(rows.length, 2);
  const moved = rows.find((row) => row.name === "Old layout");
  assert.deepEqual(moved.latest.failed, { step: 1, issue: "moved" });
  assert.equal(moved.latest.build, rows.find((row) => row.name === "Test project").latest.build);
  const result = await page.executeJavaScript(
    "window.ekiden.scenario(" + JSON.stringify(moved.id) + ")",
  );
  assert(result.latest.pictures[0].length > 1000);
}
