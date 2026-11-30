"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Schema, type Node as ProseMirrorNode } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { closeHistory, history, redo, undo } from "prosemirror-history";
import { baseKeymap } from "prosemirror-commands";
import { keymap } from "prosemirror-keymap";
import type { ImagePromptPart } from "@/lib/aigc/types";
import { cn } from "@/lib/utils";

export interface ImageReferenceChoice {
  key: string;
  name: string;
  preview: string | null;
}

const dismissEvent = "aigc-dismiss-image-reference-menu";

export function dismissImageReferenceMenu(editorId: string) {
  const editor = document.getElementById(editorId);
  if (!editor?.hasAttribute("aria-controls")) return false;
  editor.dispatchEvent(new Event(dismissEvent));
  return true;
}

const schema = new Schema({
  nodes: {
    doc: { content: "(text | reference)*" },
    text: {},
    reference: {
      inline: true, atom: true, selectable: false,
      attrs: { key: {}, name: {} },
      toDOM: (node) => ["span", { "data-image-reference": node.attrs.key }, node.attrs.name],
      parseDOM: [{ tag: "span[data-image-reference]", getAttrs: (dom) => ({
        key: dom.getAttribute("data-image-reference"), name: dom.textContent
      }) }],
      leafText: (node) => node.attrs.name
    }
  }
});

function toDoc(parts: ImagePromptPart[]) {
  return schema.node("doc", null, parts.flatMap((part) => part.type === "reference"
    ? [schema.node("reference", { key: part.key, name: part.name })] : part.text ? [schema.text(part.text)] : []));
}

function fromDoc(doc: ProseMirrorNode) {
  const parts: ImagePromptPart[] = [];
  doc.forEach((node) => parts.push(node.isText ? { type: "text", text: node.text ?? "" } :
    { type: "reference", key: node.attrs.key, name: node.attrs.name }));
  return parts;
}

type Trigger = { from: number; to: number; query: string; replacement?: boolean };
type Menu = { trigger: Trigger; left: number; y: number; above: boolean; width: number; height: number; active: number };

function choicesFor(choices: ImageReferenceChoice[], query: string) {
  return choices.map((choice, index) => ({ ...choice, number: index + 1 })).filter(
    (choice) => !query || choice.name.toLowerCase().includes(query.toLowerCase()) || `图${choice.number}`.includes(query)
  );
}

export function AigcImageReferencePrompt(props: {
  id: string; label: string; owner: string; parts: ImagePromptPart[]; choices: ImageReferenceChoice[];
  onChange: (parts: ImagePromptPart[]) => void;
  readOnly: boolean; placeholder?: string; className?: string;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latest = useRef(props);
  const open = useRef<Menu | null>(null);
  const dismissed = useRef<Trigger | null>(null);
  const replacement = useRef<Trigger | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const listId = `${props.id}-reference-options`;

  function show(value: Menu | null) {
    open.current = value;
    setMenu(value);
    const editor = viewRef.current?.dom;
    if (!editor) return;
    if (value) {
      editor.setAttribute("aria-controls", listId);
      const count = choicesFor(latest.current.choices, value.trigger.query).length;
      if (count) editor.setAttribute("aria-activedescendant", `${listId}-${Math.min(value.active, count - 1)}`);
      else editor.removeAttribute("aria-activedescendant");
    } else {
      editor.removeAttribute("aria-controls");
      editor.removeAttribute("aria-activedescendant");
    }
  }

  function refresh(view: EditorView, allowOpen: boolean) {
    const { selection, doc } = view.state;
    let trigger = replacement.current;
    if (!trigger && selection.empty) {
      const before = doc.textBetween(0, selection.from, "", "\ufffc");
      const query = before.match(/@([^@\s\ufffc]*)$/u)?.[1];
      if (query !== undefined) trigger = { from: selection.from - query.length - 1, to: selection.from, query };
    }
    if (!trigger || latest.current.readOnly || !view.hasFocus()) {
      show(null);
      return;
    }
    if (!allowOpen && !open.current) return;
    const same = (other: Trigger | undefined | null) => other?.from === trigger.from &&
      other?.query === trigger.query && other?.replacement === trigger.replacement;
    if (same(dismissed.current)) return;
    dismissed.current = null;
    const rect = view.coordsAtPos(trigger.replacement ? trigger.from : trigger.to);
    if (rect.bottom < 0 || rect.top > window.innerHeight) { show(null); return; }
    const width = Math.min(300, window.innerWidth - 16);
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const above = spaceBelow < 180 && rect.top > spaceBelow;
    const height = Math.max(44, Math.min(216, above ? rect.top - 8 : spaceBelow));
    show({
      trigger, width, height, above,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      y: above ? rect.top - 4 : rect.bottom + 4,
      active: same(open.current?.trigger) ? open.current!.active : 0
    });
  }

  function insert(view: EditorView, trigger: Trigger, choice: ImageReferenceChoice) {
    replacement.current = null;
    show(null);
    const transaction = view.state.tr.replaceWith(trigger.from, trigger.to,
      schema.node("reference", { key: choice.key, name: choice.name }));
    transaction.setSelection(TextSelection.create(transaction.doc, trigger.from + 1));
    view.dispatch(closeHistory(transaction).scrollIntoView());
    view.dispatch(closeHistory(view.state.tr));
    view.focus();
  }

  function dismiss() {
    dismissed.current = open.current?.trigger ?? null;
    replacement.current = null;
    show(null);
  }

  useLayoutEffect(() => { latest.current = props; });

  useLayoutEffect(() => {
    const host = mount.current;
    if (!host) return;
    const view = new EditorView(host, {
      state: EditorState.create({ doc: toDoc(latest.current.parts), plugins: [
        history(),
        keymap({
          "Mod-z": undo, "Shift-Mod-z": redo, "Mod-y": redo,
          Enter: (state, dispatch) => {
            dispatch?.(state.tr.insertText("\n").scrollIntoView());
            return true;
          }
        }),
        keymap(baseKeymap)
      ] }),
      editable: () => !latest.current.readOnly,
      attributes: (state) => ({
        id: latest.current.id, role: "textbox", "aria-label": latest.current.label,
        "aria-multiline": "true", "aria-readonly": String(latest.current.readOnly),
        "data-placeholder": latest.current.placeholder ?? "",
        "data-empty": String(state.doc.content.size === 0),
        class: cn("nodrag nopan nowheel cursor-text whitespace-pre-wrap break-words text-sm leading-6 outline-none data-[empty=true]:before:pointer-events-none data-[empty=true]:before:text-muted-foreground data-[empty=true]:before:content-[attr(data-placeholder)]",
          latest.current.className)
      }),
      nodeViews: {
        reference(node, editor, getPos) {
          const dom = document.createElement("span");
          dom.contentEditable = "false";
          dom.tabIndex = -1;
          dom.dataset.imageReference = node.attrs.key;
          dom.className = "inline-block max-w-[min(12rem,75%)] truncate rounded bg-emerald-500/15 px-1.5 align-bottom font-medium text-emerald-700 dark:text-emerald-300";
          dom.textContent = node.attrs.name;
          const replace = (event: Event) => {
            if (latest.current.readOnly || !dom.hasAttribute("data-missing")) return;
            const from = getPos();
            if (from === undefined) return;
            event.preventDefault();
            editor.focus();
            replacement.current = { from, to: from + node.nodeSize, query: "", replacement: true };
            dismissed.current = null;
            refresh(editor, true);
          };
          dom.addEventListener("click", replace);
          dom.addEventListener("keydown", (event) => { if (event.key === "Enter") replace(event); });
          return { dom, ignoreMutation: () => true };
        }
      },
      dispatchTransaction(transaction) {
        const next = view.state.apply(transaction);
        view.updateState(next);
        if (transaction.docChanged) {
          replacement.current = null;
          latest.current.onChange(fromDoc(next.doc));
        }
        if (!view.composing) refresh(view, transaction.docChanged && !transaction.getMeta("paste") &&
          transaction.getMeta("addToHistory") !== false && !transaction.getMeta("history$"));
      },
      handlePaste(editor, event) {
        const text = event.clipboardData?.getData("text/plain");
        if (text == null) return false;
        editor.dispatch(editor.state.tr.insertText(text.replace(/\r\n?/g, "\n")).setMeta("paste", true));
        show(null);
        return true;
      },
      handleKeyDown(editor, event) {
        const current = open.current;
        if (!current || editor.composing || event.isComposing) return false;
        const options = choicesFor(latest.current.choices, current.trigger.query);
        if (event.key === "Escape") {
          dismiss();
        } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length) {
          show({ ...current, active: (current.active + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length });
        } else if (event.key === "Enter" && options.length) {
          insert(editor, current.trigger, options[Math.min(current.active, options.length - 1)]);
        } else return false;
        event.stopPropagation();
        return true;
      },
      handleDOMEvents: {
        blur: () => { replacement.current = null; show(null); return false; },
        compositionend: (editor) => {
          requestAnimationFrame(() => { if (!editor.isDestroyed) refresh(editor, true); });
          return false;
        }
      }
    });
    viewRef.current = view;
    view.dom.addEventListener("keydown", stopCanvasKeys);
    view.dom.addEventListener(dismissEvent, dismiss);
    function stopCanvasKeys(event: KeyboardEvent) { if (event.key !== "Escape") event.stopPropagation(); }
    function reposition() { if (open.current) refresh(view, false); }
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      view.dom.removeEventListener(dismissEvent, dismiss);
      view.destroy();
      viewRef.current = null;
    };
    // The editor owns its selection and history for the duration of the mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listId]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const doc = toDoc(props.parts);
    if (!doc.eq(view.state.doc) && !view.composing) {
      view.updateState(EditorState.create({ doc, plugins: view.state.plugins }));
    } else {
      view.setProps({});
    }
    const numbers = new Map(props.choices.map((choice, index) => [choice.key, index + 1]));
    for (const chip of view.dom.querySelectorAll<HTMLElement>("[data-image-reference]")) {
      const number = numbers.get(chip.dataset.imageReference ?? "");
      chip.toggleAttribute("data-missing", number === undefined);
      chip.classList.toggle("underline", number === undefined);
      chip.classList.toggle("decoration-dotted", number === undefined);
      chip.classList.toggle("cursor-pointer", number === undefined && !props.readOnly);
      chip.tabIndex = number === undefined && props.readOnly ? -1 : 0;
      chip.title = number === undefined ? `${chip.textContent} · 参考图已失效${props.readOnly ? "" : "，点击替换引用"}` : `图${number} · ${chip.textContent}`;
      chip.setAttribute("aria-label", chip.title);
    }
  });

  const options = menu ? choicesFor(props.choices, menu.trigger.query) : [];
  const active = menu ? Math.min(menu.active, options.length - 1) : -1;

  useLayoutEffect(() => {
    if (active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, listId, menu?.trigger.query]);

  return <>
    <div ref={mount} />
    {props.parts.some((part) => part.type === "reference" && !props.choices.some((choice) => choice.key === part.key)) ?
      <p role="status" className="mt-1 text-xs text-muted-foreground">失效引用将按素材名称发送{props.readOnly ? "。" : "，点击标签可替换。"}</p> : null}
    {menu && createPortal(<div id={listId} role="listbox" aria-label="参考图候选" data-model-config-owner={props.owner}
      data-image-reference-menu=""
      className="nodrag nopan nowheel pointer-events-auto fixed z-[100] overflow-y-auto overscroll-contain rounded-lg border border-white/15 bg-[#20252c] p-1 text-sm shadow-xl"
      style={{ left: menu.left, top: menu.above ? undefined : menu.y, bottom: menu.above ? window.innerHeight - menu.y : undefined, width: menu.width, maxHeight: menu.height }}
      onMouseDown={(event) => event.preventDefault()}>
      {!options.length && <p role="status" className="px-2 py-1.5 text-muted-foreground">{props.choices.length ? "没有匹配的参考图" : "先添加参考图"}</p>}
      {options.map((choice, index) => <div key={choice.key} id={`${listId}-${index}`} role="option" aria-selected={index === active}
        className={cn("flex cursor-pointer items-center gap-2 rounded px-2 py-1.5", index === active && "bg-emerald-500/15")}
        onClick={() => { if (viewRef.current) insert(viewRef.current, menu.trigger, choice); }}>
        {choice.preview && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={choice.preview} alt="" className="size-7 shrink-0 rounded bg-card object-contain" />
        )}
        <span className="shrink-0 text-xs text-emerald-300">图{choice.number}</span><span className="truncate" title={choice.name}>{choice.name}</span>
      </div>)}
    </div>, document.body)}
  </>;
}
