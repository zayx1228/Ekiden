import { t } from "../i18n.js";
import type { Role } from "../adapters/types.js";
import type { CruiseChoices } from "./contracts.js";
import { node, iconButton } from "./elements.js";

export function roleOrder(
  choices: CruiseChoices,
  role: Role,
  label: () => string,
  selected: () => number,
  update: () => void,
) {
  const host = node("div");
  host.className = "team-order";
  let custom: number[] | undefined;
  function order() {
    return (custom ?? choices.fallbacks?.[role] ?? []).filter((id) => id < 0 || id !== selected());
  }
  function queue() {
    if (!custom) return choices.agents[selected()]!.queues[role];
    const own = (id: number) =>
      choices.agents[id]?.queues[role].filter((item, i) => i === 0 || item.inheritsSelection) ?? [];
    return [
      ...own(selected()),
      ...order().flatMap((id) =>
        own(id).map((item) => {
          const other = { ...item };
          delete other.inheritsSelection;
          return other;
        }),
      ),
    ];
  }
  function draw(locked: boolean) {
    if (!choices.fallbacks) return;
    const ids = order();
    const change = (next: number[]) => {
      custom = next;
      update();
    };
    host.replaceChildren();
    const select = node("select");
    select.ariaLabel = label() + " · " + t("添加候补");
    select.append(new Option(t("添加候补"), ""));
    for (const [id, provider] of choices.agents.entries())
      if (id !== selected() && !ids.includes(id))
        select.append(new Option(provider.label, String(id)));
    select.disabled = locked || select.childElementCount === 1 || ids.length >= 32;
    select.onchange = () => {
      if (select.value) change([...ids, Number(select.value)]);
    };
    host.append(select);
    ids.forEach((id, i) => {
      const row = node("span");
      row.append(node("span", choices.agents[id]?.label ?? t("不可用")));
      if (i > 0)
        row.append(
          iconButton(t("提高优先级"), "ArrowLeft", () => {
            const next = ids.slice();
            next.splice(i, 1);
            next.splice(i - 1, 0, id);
            change(next);
          }),
        );
      row.append(iconButton(t("移除候补"), "X", () => change(ids.filter((_, at) => i !== at))));
      host.append(row);
    });
    host.inert = locked;
  }
  return {
    host,
    draw,
    queue,
    valid: () => order().every((id) => !!choices.agents[id]),
    selection: () => custom && order(),
    apply(ids?: number[]) {
      custom = ids;
    },
  };
}
