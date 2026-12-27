/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { MountOption, MountSelection } from "../relay.js";
import { node } from "./elements.js";

/** A fixed, visible selection scoped to one launch. Checkbox state never
 * rewrites project or conversation bindings. */
export function mountPicker(host: HTMLElement, options: MountOption[], initial?: MountSelection) {
  const title = node("summary");
  const details = node("details");
  details.className = "mount-picker";
  const list = node("div");
  const selected = initial && new Set(initial.map((ref) => ref.id));
  const items = options.map(({ id, name, version, selected: checked }) => {
    const label = node("label");
    const input = node("input");
    input.type = "checkbox";
    input.checked = selected ? selected.has(id) : checked;
    label.append(input, node("span", name));
    list.append(label);
    return { id, version, input };
  });
  function value() {
    return items.flatMap(({ id, version, input }) => (input.checked ? [{ id, version }] : []));
  }
  function update() {
    title.textContent = t("本次挂载 · {0} 个技能", value().length);
  }
  list.onchange = update;
  details.append(title, list);
  update();
  host.replaceChildren(details);
  details.hidden = !items.length;
  return {
    value,
    languageChanged: update,
    lock(disabled: boolean) {
      for (const { input } of items) input.disabled = disabled;
    },
  };
}
