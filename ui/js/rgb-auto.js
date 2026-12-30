"use strict";
/* RGB page, the parts around the lights: the profiles row, the automation bar under the panel (lights out on lock / idle /
   schedule, profiles per game), the conflict chip and the "Missing something?" link. State comes from the recorder (`rgb_status`). */

(function () {
  const { h, api } = App;
  const inv = (c, a) => api.invoke(c, a);
  const toast = (e) => App.toast(App.t("rgb.err", { err: e }), "err");
  let stat = {}, statAt = 0;
  /** programs the user closed with the button, whose autostart was not decided yet: the button for it stays */
  let closedApps = [];

  const hm = (min) => String(Math.floor(min / 60)).padStart(2, "0") + ":" + String(min % 60).padStart(2, "0");
  const minutes = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ""); return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : null; };

  const A = (App.RGBAuto = {
    stat: () => stat,
    async refresh() {
      try { stat = (await inv("rgb_status")) || {}; statAt = Date.now(); } catch (_) { /* keep the last */ }
      return stat;
    },
    /** takes a status the caller has just fetched, instead of asking the recorder for the same thing again */
    adopt(s) { stat = s || {}; statAt = Date.now(); },
    /** programs closed elsewhere (the page's gate): the page then still offers to stop their autostart */
    noteClosed(names) { closedApps = [...new Set([...closedApps, ...names])]; },
    /** the last status if it is younger than `ms`, else null (the caller then asks for a new one) */
    recent(ms) { return Date.now() - statAt < ms && stat.installed !== undefined ? stat : null; },

    /** Other lighting programs that run and may overwrite our colours. */
    conflictChip(reload) {
      const c = stat.conflicts || [];
      const apps = [...new Set([...c, ...closedApps])];
      if (!apps.length) return null;
      const out = [];
      if (c.length) {
        out.push(h("span", { class: "chip warn", text: "⚠ " + c[0] + (c.length > 1 ? " +" + (c.length - 1) : ""), title: App.t("rgb.conflictTip", { apps: c.join(", ") }) }));
        // two separate choices: close them now, and (not the same thing) stop them starting with Windows
        out.push(h("button", { class: "chip warn act", text: c.length === 1 ? App.t("rgb.closeOther", { name: c[0] }) : App.t("rgb.closeAll"),
          title: App.t("rgb.closeTip", { apps: c.join(", ") }),
          onClick: async (e) => {
            const b = e.currentTarget;
            b.disabled = true;
            try {
              await inv("rgb_close_conflicts", { names: c });
              closedApps = [...new Set([...closedApps, ...c])];
              App.toast(App.t("rgb.closed", { apps: c.join(", ") }), "ok");
              await new Promise((r) => setTimeout(r, 2500));   // the recorder looks at the process list every 2 s
              await A.refresh();
              if (reload) await reload();
            } catch (err) { toast(err); b.disabled = false; }
          } }));
      }
      out.push(h("button", { class: "chip warn act", text: App.t("rgb.noAutostart"), title: App.t("rgb.noAutostartTip", { apps: apps.join(", ") }),
        onClick: async (e) => {
          const b = e.currentTarget;
          b.disabled = true;
          try {
            await inv("rgb_disable_autostart", { names: apps });
            closedApps = closedApps.filter((x) => !apps.includes(x));
            App.toast(App.t("rgb.noAutostartDone", { apps: apps.join(", ") }), "ok");
            if (reload) await reload();
          } catch (err) { toast(err); b.disabled = false; }
        } }));
      return out;
    },

    /** "Lights are out" while a lock / idle / schedule rule holds them off. */
    awayChip() {
      // switched off by the user: on Simple the look "Lights off" says it; elsewhere the way back is right here
      if (stat.away === "off") return h("button", { class: "chip on", text: App.t("rgb.away.off"), title: App.t("rgb.look.offBack"), onClick: async (e) => { const b = e.currentTarget; try { await inv("rgb_dark", { on: false }); await A.refresh(); b.remove(); } catch (err) { toast(err); } } });
      return stat.away ? h("span", { class: "chip", text: App.t("rgb.away." + stat.away), title: App.t("rgb.awayTip") }) : null;
    },

    /** The profiles row (App.ui.saved). `reload` re-reads the scene. */
    profileBar(reload) {
      const names = stat.profiles || [], active = stat.profile, sizes = stat.profile_sizes || {};
      const run = async (fn) => { try { await fn(); await A.refresh(); } catch (e) { toast(e); } await reload(); };
      return App.ui.saved({
        cap: App.t("rgb.profiles"), active, dirty: !!stat.profile_dirty,
        items: names.map((n) => ({ id: n, name: n, empty: !sizes[n], title: sizes[n] ? App.t("rgb.profileSize", { n: sizes[n] }) : App.t("rgb.profileEmpty") })),
        onPick: (name) => run(async () => { await inv("rgb_profile", { action: "load", name }); if (stat.dark) await inv("rgb_dark", { on: false }); }),
        saveTip: App.t("rgb.profileDirty"),
        onSave: active ? () => run(() => inv("rgb_profile", { action: "save", name: active })) : null,
        addTip: App.t("rgb.profileNew"), placeholder: App.t("rgb.profileName"),
        onAdd: (name) => run(async () => {
          await inv("rgb_profile", { action: "save", name });
          const n = ((await A.refresh()).profile_sizes || {})[name] || 0;
          // a profile that holds no device would change nothing when loaded: say so right away
          App.toast(n ? App.t("rgb.profileSaved", { name, n }) : App.t("rgb.profileEmpty"), n ? "ok" : "err");
        }),
        delTip: App.t("rgb.profileDel"),
        onDelete: names.includes(active) ? () => run(() => inv("rgb_profile", { action: "delete", name: active })) : null,
      });
    },
    /** The bar under the panel: when the lights go out by themselves, and a pop-up for the profile a game switches to. */
    bar(reload, devs) {
      const p = stat.power || { lock: true, idle_min: 0, schedule: false, from: 1380, to: 420 };
      const save = async (patch) => { Object.assign(p, patch); try { await inv("rgb_power", { power: p }); await A.refresh(); } catch (e) { toast(e); } };
      const tog = (on, fn) => h("span", { class: "toggle" + (on ? " on" : ""), role: "switch", onClick: (e) => { const t = e.currentTarget; t.classList.toggle("on"); fn(t.classList.contains("on")); } });
      const idle = h("select", { class: "field" }, [0, 2, 5, 10, 20, 30, 60].map((m) => h("option", { value: m, text: m ? App.t("rgb.minutes", { n: m }) : App.t("rgb.never"), selected: m === p.idle_min })));
      idle.onchange = () => save({ idle_min: +idle.value });
      const from = h("input", { class: "field", type: "time", value: hm(p.from) }), to = h("input", { class: "field", type: "time", value: hm(p.to) });
      from.onchange = () => { const m = minutes(from.value); if (m != null) save({ from: m }); };
      to.onchange = () => { const m = minutes(to.value); if (m != null) save({ to: m }); };

      // games: one row per game seen by the EQ, each with a choice of profile
      const pop = h("div", { class: "agpop", hidden: true });
      const fillGames = async () => {
        const r = await inv("recorder_cmd", { cmd: "eq-get" }).catch(() => null);
        const st = (r && r.ok && r.state) || {};
        const seen = st.seen_games || {};
        const list = (st.recent_games && st.recent_games.length ? st.recent_games : Object.keys(seen).sort());
        const profs = stat.profiles || [];
        pop.replaceChildren(...(list.length && profs.length ? list.map((g) => {
          const sel = h("select", { class: "field" }, h("option", { value: "-", text: "—" }), profs.map((n) => h("option", { value: n, text: n, selected: (stat.game_profiles || {})[g] === n })));
          sel.onchange = async () => { try { await inv("rgb_game_profile", { game: g, profile: sel.value }); await A.refresh(); } catch (e) { toast(e); } };
          return h("div", { class: "arow" }, h("span", { text: (seen[g] || g).replace(/-/g, " ") }), sel);
        }) : [h("div", { class: "faint", text: App.t(profs.length ? "rgb.gamesNone" : "rgb.gamesNoProfile") })]));
      };
      const gbtn = h("button", { class: "chip rp", text: App.t("rgb.games") + " ▾", title: App.t("rgb.gamesTip"), onClick: async (e) => {
        e.stopPropagation();
        if (pop.hidden) await fillGames();
        pop.hidden = !pop.hidden;
      } });
      document.addEventListener("click", (e) => { if (!pop.hidden && !pop.contains(e.target)) pop.hidden = true; });

      const grp = (label, ...ctl) => h("div", { class: "afg" }, h("span", { text: label }), ...ctl);
      // two groups: what puts the lights out (left), and the actions (right); on a narrow window they stack, never wrap loosely
      return h("div", { class: "rfoot" },
        h("div", { class: "rflights" },
          h("span", { class: "cap", text: App.t("rgb.autoLights"), title: App.t("rgb.autoTip") }),
          grp(App.t("rgb.autoLock"), tog(p.lock, (v) => save({ lock: v }))),
          grp(App.t("rgb.autoIdle"), idle),
          grp(App.t("rgb.autoSched"), from, h("span", { class: "dash", text: "–" }), to, tog(p.schedule, (v) => save({ schedule: v })))),
        h("div", { class: "rfact" }, h("div", { class: "agwrap" }, gbtn, pop), A.missingLink(devs)));
    },

    /** "Missing something?": opens a pre-filled GitHub issue (nothing is sent until the user submits it there). */
    missingLink(devs) {
      return h("button", { class: "linkbtn rmiss", text: App.t("rgb.missing"), title: App.t("rgb.missingTip"), onClick: async () => {
        const ver = await App.Update.version().catch(() => "");
        const body = `${App.t("rgb.missingBody")}\n\n\n---\nBuffer ${ver || ""}\nRGB: ${(devs || []).map((d) => d.name).join(", ")}`;
        const url = "https://github.com/Wheatlay/Buffer/issues/new?labels=rgb&title=" + encodeURIComponent("RGB: ") + "&body=" + encodeURIComponent(body);
        try { await inv("open_issue_page", { url }); } catch (e) { toast(e); }
      } });
    },
  });
})();
