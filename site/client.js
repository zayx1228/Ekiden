// Progressive enhancements for file:// and HTTP. No network, storage or analytics.
(() => {
  const all = (q, el = document) => Array.from(el.querySelectorAll(q));
  const one = (q, el = document) => el.querySelector(q);
  const zh = document.documentElement.lang === "zh-CN";
  // Animate only visible content. With JS off, everything stays in its final position.
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  if (motion.matches && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        if (!motion.matches) continue;
        entry.target.classList.add("in-view");
      }
    });
    for (const item of all(
      ".agents span, .story, .experiment, .tour-index, .tour-views, .faq h2, .answers, .close-type, .platforms, .footer-columns",
    ))
      observer.observe(item);
  }
  const closeMenus = (event) => {
    for (const menu of all(".nav details[open]")) {
      if (event.type === "keydown") {
        if (event.key !== "Escape") continue;
        one("summary", menu).focus();
      } else if (menu.contains(event.target)) {
        // Tab and pointer focus land on the link before the activation click.
        if (event.type !== "click" || !event.target.closest("a")) continue;
      }
      menu.open = false;
    }
  };
  for (const type of ["click", "focusin", "keydown"]) document.addEventListener(type, closeMenus);

  const player = one(".player");
  const race = one(".race");
  if (race) {
    const toggle = one(".toggle-motion", race);
    const stills = new Map(all("[data-motion]", race).map((img) => [img, img.getAttribute("src")]));
    const autoplay = () => motion.matches && !navigator.connection?.saveData;
    let running = autoplay();
    let visible = !("IntersectionObserver" in window);
    let playing;
    const update = () => {
      const show = running && visible && !document.hidden && !player.open;
      const next = show ? one("input:checked + label + .race-leg img", race) : null;
      if (next !== playing) {
        if (playing) playing.src = stills.get(playing);
        if (next) next.src = next.dataset.motion;
        playing = next;
      }
      toggle.dataset.playing = String(running);
      const play = zh ? "播放巡航动画" : "Play cruise animation";
      const pause = zh ? "暂停巡航动画" : "Pause cruise animation";
      toggle.setAttribute("aria-label", running ? pause : play);
      toggle.title = running ? pause : play;
    };
    toggle.onclick = () => {
      running = !running;
      update();
    };
    toggle.hidden = false;
    if (!visible) {
      new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting;
        update();
      }).observe(race);
    }
    race.addEventListener("change", update);
    motion.addEventListener("change", () => {
      running = autoplay();
      update();
    });
    document.addEventListener("visibilitychange", update);
    player.addEventListener("close", update);
    player.addEventListener("toggle", update);
    update();
  }

  if (player?.showModal) {
    const recording = one("img", player);
    const film = one(".film", player);
    const video = one("video", film);
    const chapters = all("[data-time]", film);
    const failure = one(".film-error", film);
    video.addEventListener("error", () => {
      if (video.hasAttribute("src")) failure.hidden = false;
    });
    const play = () => {
      // Keep native controls and a direct download available if playback is blocked.
      video.play().catch(() => {});
    };
    const highlight = () => {
      const current = chapters.findLast(
        (button) => Number(button.dataset.time) <= video.currentTime,
      );
      for (const button of chapters) {
        if (current === button) button.setAttribute("aria-current", "time");
        else button.removeAttribute("aria-current");
      }
    };
    for (const button of chapters) {
      button.onclick = () => {
        video.currentTime = Number(button.dataset.time);
        highlight();
        play();
      };
    }
    video.addEventListener("timeupdate", highlight);
    const openDemo = (link, start = 0) => {
      const movie = link.hasAttribute("data-film");
      const title = link.dataset.title;
      one("h2", player).textContent = title;
      recording.hidden = movie;
      film.hidden = !movie;
      if (movie) {
        const tall = matchMedia("(orientation: portrait)").matches;
        film.classList.toggle("portrait", tall);
        failure.hidden = true;
        video.src = tall ? link.dataset.portrait : link.href;
        one("a[download]", film).href = video.src;
      }
      player.showModal();
      if (movie) {
        if (start) video.currentTime = start;
        highlight();
        play();
      } else {
        recording.alt = title;
        recording.src = link.href;
      }
    };
    const filmSupported = video.canPlayType("video/mp4");
    for (const link of all("[data-demo]")) {
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (link.hasAttribute("data-film") && !filmSupported) return;
        event.preventDefault();
        openDemo(link);
      });
    }
    const clip = one("[data-clip]");
    if (clip && filmSupported) {
      clip.hidden = false;
      clip.onclick = () =>
        openDemo(one("[data-film]"), Number(one("input:checked", race).dataset.at));
    }
    // In a background window the native close event may run after a second open.
    const stop = () => {
      if (player.open) return;
      recording.removeAttribute("src");
      if (video.hasAttribute("src")) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
    };
    const dismiss = () => {
      player.close();
      stop();
    };
    one(".player-top button", player).onclick = dismiss;
    player.oncancel = (event) => {
      event.preventDefault();
      dismiss();
    };
    player.onclose = stop;
    player.onclick = (e) => {
      if (e.target === player) dismiss();
    };
  }

  // Run the search regression from example:cruise. Both implementations receive
  // the same promise. Timing only controls the presentation, never the result.
  const trial = one(".experiment");
  if (trial) {
    const query = one(".query span", trial);
    const [before, after] = all("output", trial);
    const status = one('[role="status"]', trial);
    const replay = one("button", trial);
    const empty = after.textContent;
    const cleared = query.textContent;
    const result = status.textContent;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, motion.matches ? ms : 0));
    replay.hidden = false;
    replay.onclick = async () => {
      if (replay.getAttribute("aria-disabled") === "true") return;
      replay.setAttribute("aria-disabled", "true");
      trial.dataset.step = "search";
      query.textContent = "old";
      before.textContent = after.textContent = "…";
      status.textContent = zh ? "正在搜索 old…" : "Searching for old…";
      let respond;
      const pending = new Promise((resolve) => {
        respond = resolve;
      });
      const fetchResults = () => pending;
      const show = (el, items) => {
        el.textContent = items[0] ?? empty;
      };
      async function original(text) {
        if (!text) return show(before, []);
        show(before, await fetchResults(text));
      }
      let revision = 0;
      async function fixed(text) {
        const id = ++revision;
        if (!text) return show(after, []);
        const items = await fetchResults(text);
        if (id === revision) show(after, items);
      }
      const initial = [original("old"), fixed("old")];
      await wait(650);
      query.textContent = cleared;
      trial.dataset.step = "clear";
      status.textContent = zh
        ? "已清空，等待旧请求返回…"
        : "Cleared. The request is still pending…";
      await Promise.all([original(""), fixed("")]);
      await wait(950);
      respond(["old"]);
      await Promise.all(initial);
      trial.dataset.step = "done";
      status.textContent = result;
      replay.removeAttribute("aria-disabled");
    };
  }

  // Recommend only a platform, never guess CPU architecture or auto-download.
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  const mobileOS =
    navigator.userAgentData?.mobile ||
    /Android|iPhone|iPad/i.test(navigator.userAgent) ||
    (platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const installer = one('[data-ui="install-options"]');
  if (!mobileOS && installer) {
    const detected = /^Win/.test(platform)
      ? "win"
      : /^Mac/i.test(platform)
        ? "mac"
        : /^Linux/.test(platform)
          ? "source"
          : null;
    if (detected) one(`[data-platform="${detected}"] small`, installer).hidden = false;
  }

  const tabs = all('[role="tab"]');
  // The full-size PNG follows the same theme as the responsive preview,
  // including when the OS changes appearance while the page is open.
  for (const source of all(".app-frame source[data-original]")) {
    const theme = window.matchMedia(source.media);
    const link = source.closest("a");
    const light = link.href;
    const sync = () => {
      link.href = theme.matches ? source.dataset.original : light;
    };
    theme.addEventListener("change", sync);
    sync();
  }
  function select(selected) {
    tabs.forEach((tab) => {
      const active = tab === selected;
      tab.tabIndex = active ? 0 : -1;
      tab.setAttribute("aria-selected", String(active));
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
    });
  }
  function linkedTab() {
    const target = tabs.find((tab) => "#" + tab.getAttribute("aria-controls") === location.hash);
    if (target) {
      select(target);
      one(".tour").scrollIntoView();
    }
  }
  if (tabs.length) {
    const list = one(".tour-links");
    const mobile = matchMedia("(max-width: 799px)");
    const align = () =>
      list.setAttribute("aria-orientation", mobile.matches ? "horizontal" : "vertical");
    align();
    mobile.addEventListener("change", align);
    list.hidden = false;
    select(tabs[0]);
    linkedTab();
    window.addEventListener("hashchange", linkedTab);
    // The offline guide can keep the old hash after a tab change. Clicking
    // the same fragment again fires no hashchange, even if its panel is hidden.
    for (const link of all('a[href^="#panel-"]')) {
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        if (link.hash === location.hash) {
          event.preventDefault();
          linkedTab();
        }
      });
    }
  }
  function switchToTab(tab) {
    select(tab);
    // file:// can deny same-document history edits.
    if (location.protocol.startsWith("http"))
      history.replaceState(null, "", "#" + tab.getAttribute("aria-controls"));
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => switchToTab(tab));
    tab.addEventListener("keydown", (event) => {
      const order = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        ArrowUp: (index + tabs.length - 1) % tabs.length,
        ArrowDown: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (!Object.hasOwn(order, event.key)) return;
      event.preventDefault();
      const next = tabs[order[event.key]];
      switchToTab(next);
      next.focus();
    });
  });

  const account = one(".account-demo");
  if (account) {
    account.hidden = false;
    const showAccounts = () => {
      if (location.hash === "#accounts") account.closest("details").open = true;
    };
    showAccounts();
    window.addEventListener("hashchange", showAccounts);
    const update = () => {
      const selected = one("input:checked", account);
      const current = Number(selected.value);
      all("li", account).forEach((row, i) => {
        row.dataset.state = i < current ? "limited" : i === current ? "current" : "next";
      });
      one("output", account).textContent = selected.dataset.result;
    };
    account.addEventListener("change", update);
    update();
  }

  const guide = one(".guide-menu");
  if (guide) {
    const mobile = window.matchMedia("(max-width: 899px)");
    const toggle = () => {
      guide.open = !mobile.matches;
    };
    toggle();
    mobile.addEventListener("change", toggle);
    const input = one("input", guide);
    const sections = all("section", guide);
    const result = one('[role="status"]', guide);
    const list = one(".topics-list", guide);
    document.addEventListener("keydown", (e) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        one("dialog[open]")
      )
        return;
      if (e.key === "/" && !e.target.closest?.("input, textarea, [contenteditable]")) {
        e.preventDefault();
        guide.open = true;
        input.focus();
        input.select();
      } else if (e.key === "Escape" && e.target === input) {
        if (input.value) {
          input.value = "";
          input.dispatchEvent(new Event("input"));
          e.preventDefault();
        } else if (mobile.matches) {
          guide.open = false;
          one("summary", guide).focus();
        }
      } else if (e.key === "Enter" && e.target === input && input.value.trim()) {
        one("nav a:not([hidden])", guide)?.click();
      }
    });
    input.addEventListener("input", () => {
      const words = input.value.trim().toLowerCase().split(/\s+/);
      for (const section of sections) {
        const links = all("a", section);
        for (const link of links) {
          const text = (link.textContent + " " + link.dataset.topics).toLowerCase();
          link.hidden = !words.every((word) => text.includes(word));
        }
        section.hidden = links.every((link) => link.hidden);
      }
      list.scrollTop = 0;
      const count = all("nav a:not([hidden])", guide).length;
      result.textContent = !words[0]
        ? ""
        : !count
          ? zh
            ? "没有匹配的主题。"
            : "No matching topics."
          : zh
            ? `找到 ${count} 个主题`
            : `${count} matching topic${count === 1 ? "" : "s"}`;
    });
    const current = one('[aria-current="page"]', guide);
    if (current && !mobile.matches) list.scrollTop = Math.max(0, current.offsetTop - 180);
  }
  for (const block of all(".prose pre")) {
    const button = document.createElement("button");
    const label = zh ? "复制" : "Copy";
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-live", "polite");
    button.className = "copy";
    const wrapper = document.createElement("div");
    wrapper.className = "code";
    block.replaceWith(wrapper);
    wrapper.append(block, button);
    let timer;
    button.onclick = async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(block.textContent);
        button.textContent = zh ? "已复制" : "Copied";
      } catch {
        const range = document.createRange();
        range.selectNodeContents(block);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        button.textContent = zh ? "请手动复制" : "Copy selection";
        return;
      }
      timer = setTimeout(() => {
        button.textContent = label;
      }, 2000);
    };
  }

  const outline = all(".on-page a");
  if (outline.length) {
    const headings = outline.map((link) =>
      document.getElementById(decodeURIComponent(link.hash.slice(1))),
    );
    let active = -1;
    const update = () => {
      const index = headings.findLastIndex((h) => h?.getBoundingClientRect().top < 150);
      if (index === active) return;
      outline[active]?.removeAttribute("aria-current");
      outline[index]?.setAttribute("aria-current", "location");
      active = index;
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
  }
})();
