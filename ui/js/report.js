"use strict";
/* A report about a problem, for the user to send if they like. The recorder writes it (ml-recorder/src/trouble.rs) without names and
   serial numbers; here it can be read and cut before anything leaves the PC. Sending = a GitHub issue opened in the browser with the text in
   it, which the user still has to submit there. When something failed several times in a day, a bar offers it, once. */

App.Report = (function () {
  const { h, api, S } = App;
  // what a browser and GitHub take in an address
  const ROOM = 6500;
  let box = null, bar = null;

  /** the body that fits in the link: the text whole, or its start and its end */
  function fitted(text) {
    const size = (t) => encodeURIComponent(t).length;
    if (size(text) <= ROOM) return text;
    // the first block, up to an empty line, says what the PC is
    const lines = text.split("\n"), gap = lines.findIndex((l) => !l.trim()), head = lines.slice(0, gap > 0 && gap < 40 ? gap : 12); let tail = [];
    while (head.length > 3 && size(head.join("\n")) > ROOM * 0.7) head.pop();
    for (let i = lines.length - 1; i >= head.length; i--) { if (size([...head, "[...]", lines[i], ...tail].join("\n")) > ROOM) break; tail = [lines[i], ...tail]; }
    return [...head, "[...]", ...tail].join("\n");
  }

  function close() { if (box) box.remove(); box = null; }

  /** `kind`: what failed; "hardware" = nothing did, it only tells what this PC has and what Buffer can read of it */
  async function open(kind) {
    close();
    const hw = kind === "hardware", hint = App.t(hw ? "rep.hwWhat" : "rep.what"), title = App.t(hw ? "rep.hw" : "rep.title");
    const what = h("textarea", { class: "field", rows: 3, placeholder: hint }), log = h("textarea", { class: "field mono", rows: 14, spellcheck: false, "aria-label": App.t("rep.log") });
    const all = () => `${what.value.trim() || hint}\n\n\`\`\`\n${log.value.trim()}\n\`\`\``;
    const copy = h("button", { class: "btn", text: App.t("rep.copy"), onClick: async () => { try { await navigator.clipboard.writeText(all()); App.toast(App.t("rep.copied"), "ok"); } catch { log.select(); } } });
    const send = h("button", { class: "btn acc", text: App.t("rep.send") + " ↗", title: App.t("rep.sendTip"), onClick: async () => {
      const whole = all(), body = `${what.value.trim() || hint}\n\n\`\`\`\n${fitted(log.value.trim())}\n\`\`\``;
      try { await navigator.clipboard.writeText(whole); } catch { /* the link has the most of it */ }
      try { await api.invoke("open_issue_page", { url: "https://github.com/Wheatlay/Buffer/issues/new?title=" + encodeURIComponent((hw ? "Hardware" : kind ? App.t("rep.k." + kind) : "Buffer") + ": ") + "&body=" + encodeURIComponent(body) }); if (!hw) quiet(); close(); App.toast(App.t("rep.opened")); } catch (e) { App.toast(String(e), "err"); }
    } });
    box = h("div", { class: "repback", onClick: (e) => { if (e.target === box) close(); }, onKeydown: (e) => { if (e.key === "Escape") close(); } }, h("div", { class: "card2 repbox", role: "dialog", "aria-modal": "true", "aria-label": title },
      h("div", { class: "hd" }, h("b", { text: title }), h("span", { class: "sp" }), h("button", { class: "fico", text: "×", "aria-label": App.t("rep.no"), onClick: close })), h("p", { class: "muted", text: App.t("rep.D") }), what, log, h("div", { class: "hd" }, h("span", { class: "sp" }), copy, send)));
    document.body.append(box); what.focus();
    try { const r = await api.invoke("recorder_cmd", { cmd: hw ? "report hardware" : "report" }); log.value = r.text; } catch (e) { log.value = String((e && e.message) || e); }
  }

  const quiet = () => { if (bar) bar.remove(); bar = null; if (S.recorder) S.recorder.trouble = null; api.invoke("recorder_cmd", { cmd: "report-quiet" }).catch(() => {}); };

  /* ── what works, for the table of known hardware: asked once, never sent before a yes (ml-recorder/src/share.rs) ── */
  let asked = false;
  const answer = async (on) => { if (bar) bar.remove(); bar = null; close(); const r = await api.invoke("recorder_cmd", { cmd: "share-set " + (on ? "on" : "off") }); if (S.recorder) S.recorder.share = r.share; if (on) App.toast(App.t("hw.on"), "ok"); return r.share; };

  /** The exact list, and yes or no. `done` hears the answer. */
  async function share(done) {
    close();
    const list = h("textarea", { class: "field mono", rows: 14, readonly: true, "aria-label": App.t("hw.q") }), say = (on) => answer(on).then(done || (() => {})).catch((e) => App.toast(String(e), "err"));
    const yes = h("button", { class: "btn acc", text: App.t("mon.shareYes"), disabled: true, onClick: () => say(true) });
    box = h("div", { class: "repback", onClick: (e) => { if (e.target === box) close(); }, onKeydown: (e) => { if (e.key === "Escape") close(); } }, h("div", { class: "card2 repbox", role: "dialog", "aria-modal": "true", "aria-label": App.t("hw.q") },
      h("div", { class: "hd" }, h("b", { text: App.t("hw.q") }), h("span", { class: "sp" }), h("button", { class: "fico", text: "×", "aria-label": App.t("rep.no"), onClick: close })), h("p", { class: "muted", text: App.t("hw.D") }), list,
      h("div", { class: "hd" }, h("span", { class: "sp" }), h("button", { class: "btn", text: App.t("mon.shareNo"), onClick: () => say(false) }), yes)));
    document.body.append(box); list.focus();
    try { const r = await api.invoke("recorder_cmd", { cmd: "share-rows" }); list.value = r.items.map((i) => `${i.ok ? "✓" : "–"} ${i.kind}: ${i.name}: ${i.what}`).join("\n"); yes.disabled = false; } catch (e) { list.value = String((e && e.message) || e); }
  }

  /** called with every status of the recorder */
  function check() {
    if (S.recorder && S.recorder.share && S.recorder.share.ask && !asked && !bar && !box && !S.recorder.trouble) {
      asked = true;
      bar = h("div", { class: "montrial repbar", role: "status" }, h("span", { text: App.t("hw.q") }), h("button", { class: "btn acc", text: App.t("hw.see"), onClick: () => { bar.remove(); bar = null; share(); } }), h("button", { class: "btn", text: App.t("rep.no"), onClick: () => answer(false).catch(() => {}) }));
      document.body.append(bar);
    }
    const t = S.recorder && S.recorder.trouble;
    if (!t || bar || box) return;
    bar = h("div", { class: "montrial repbar", role: "status" }, h("span", { text: App.t("rep.often", { what: App.t("rep.k." + t.kind), n: t.n }) }), h("button", { class: "btn acc", text: App.t("rep.look"), onClick: () => { bar.remove(); bar = null; S.recorder.trouble = null; open(t.kind); quiet(); } }), h("button", { class: "btn", text: App.t("rep.no"), onClick: quiet }));
    document.body.append(bar);
  }
  return { open, check, share, answer };
})();
