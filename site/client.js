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
      ".agents span, .tour h2, .tour-links, .relay-info, .account-demo, .case-copy, .run-summary, .faq h2, .answers, .packages, .footer-columns",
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
  if (player?.showModal) {
    const recording = one("img", player);
    for (const link of all("[data-demo]")) {
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        const title = link.dataset.title;
        one("h2", player).textContent = title;
        recording.alt = title;
        recording.src = link.href;
        player.showModal();
      });
    }
    // Native close events may wait for a paint in a hidden desktop window.
    // Stop the GIF during dismissal, before the next demo can open.
    const stop = () => {
      if (!player.open) recording.removeAttribute("src");
    };
    const dismiss = () => {
      player.close();
      stop();
    };
    one("button", player).onclick = dismiss;
    player.oncancel = (event) => {
      event.preventDefault();
      dismiss();
    };
    player.onclose = stop;
    player.onclick = (e) => {
      if (e.target === player) dismiss();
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
    linkedTab();
    window.addEventListener("hashchange", linkedTab);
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
