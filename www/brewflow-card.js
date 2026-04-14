function generateUUID() {
  if (typeof crypto !== "undefined" && crypto.randomUUID)
    return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

class BrewflowCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._view = "main";
    this._builder = null;
    this._scheduleList = [];
    this._runs = [];
    this._inited = false;
  }

  setConfig(config) {
    this._config = config;
  }
  getCardSize() {
    return 8;
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._init();
    const modalOpen = this.shadowRoot.querySelector(".modal-overlay.open");
    if (!modalOpen && this._view === "main") this._renderMain();
  }

  _init() {
    this._hass.connection.subscribeEvents((event) => {
      if (event.event_type === "brewflow_schedules_listed") {
        this._scheduleList = event.data.schedules || [];
        if (this._view === "main") this._renderMain();
      }
      if (event.event_type === "brewflow_runs_listed") {
        this._runs = event.data.runs || [];
        if (this._view === "logs") this._renderLogs();
      }
      if (
        event.event_type === "brewflow_schedule_saved" ||
        event.event_type === "brewflow_schedule_deleted"
      ) {
        this._call("brewflow", "list_schedules", {});
      }
    });
    setTimeout(() => this._call("brewflow", "list_schedules", {}), 300);
  }

  _call(domain, service, data = {}) {
    return this._hass.callService(domain, service, data);
  }

  _attr(key) {
    return this._hass?.states["brewflow.state"]?.attributes?.[key] ?? null;
  }

  _status() {
    return this._hass?.states["brewflow.state"]?.state ?? "idle";
  }

  _elapsed(iso) {
    if (!iso) return "\u2014";
    const dt = new Date(iso);
    if (isNaN(dt)) return "\u2014";
    const s = Math.floor((Date.now() - dt) / 1000);
    if (s < 0) return "\u2014";
    const d = Math.floor(s / 86400),
      h = Math.floor((s % 86400) / 3600),
      m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  _track(cur, total) {
    return Array.from({ length: total }, (_, i) => {
      const s = i + 1;
      const c = s < cur ? "dot done" : s === cur ? "dot active" : "dot";
      const l =
        s < total ? `<div class="line${s < cur ? " done" : ""}"></div>` : "";
      return `<div class="${c}"></div>${l}`;
    }).join("");
  }

  // ── Modals ────────────────────────────────────────────────

  _modal(html) {
    const ov = this.shadowRoot.querySelector(".modal-overlay");
    const ct = this.shadowRoot.querySelector(".modal-content");
    if (!ov || !ct) return;
    ct.innerHTML = html;
    ov.classList.add("open");
    ov.onclick = (e) => {
      if (e.target === ov) this._closeModal();
    };
    ct.querySelectorAll("[data-action]").forEach((el) =>
      el.addEventListener("click", () => this._modalAction(el.dataset)),
    );
  }

  _closeModal() {
    this.shadowRoot.querySelector(".modal-overlay")?.classList.remove("open");
    setTimeout(() => this._renderMain(), 80);
  }

  _modalAction(ds) {
    if (ds.action === "close") {
      this._closeModal();
    } else if (ds.action === "stop-confirm") {
      this._call("brewflow", "stop", {});
      this._closeModal();
    } else if (ds.action === "launch-confirm") {
      this._call("brewflow", "launch", { schedule_id: ds.id });
      this._closeModal();
    } else if (ds.action === "delete-confirm") {
      this._call("brewflow", "delete_schedule", { schedule_id: ds.id });
      this._closeModal();
    }
  }

  _confirmStop() {
    const name = this._attr("schedule_name") || "this schedule";
    this._modal(`
      <div class="mh"><span class="mt">Stop fermentation?</span><button data-action="close" class="mx">&#x2715;</button></div>
      <div class="mb"><p class="mn">This will stop <strong>${name}</strong> and save the run log.</p></div>
      <div class="mf"><button class="btn" data-action="close">Cancel</button><button class="btn danger" data-action="stop-confirm">Stop</button></div>`);
  }

  _confirmLaunch(id, name) {
    this._modal(`
      <div class="mh"><span class="mt">Launch schedule?</span><button data-action="close" class="mx">&#x2715;</button></div>
      <div class="mb"><p class="mn">Start <strong>${name}</strong>? Make sure your fermenter is ready and yeast is pitched.</p></div>
      <div class="mf"><button class="btn" data-action="close">Cancel</button><button class="btn primary" data-action="launch-confirm" data-id="${id}">Launch</button></div>`);
  }

  _confirmDelete(id, name) {
    this._modal(`
      <div class="mh"><span class="mt">Delete schedule?</span><button data-action="close" class="mx">&#x2715;</button></div>
      <div class="mb"><p class="mn">Permanently delete <strong>${name}</strong>? This cannot be undone.</p></div>
      <div class="mf"><button class="btn" data-action="close">Cancel</button><button class="btn danger" data-action="delete-confirm" data-id="${id}">Delete</button></div>`);
  }

  // ── Main view ─────────────────────────────────────────────

  _renderMain() {
    const active = this._status() === "active";
    const step = this._attr("step") || 0;
    const total = this._attr("total_steps") || 0;
    const name = this._attr("schedule_name") || "";
    const label = this._attr("step_label") || "";
    const targetTemp = this._attr("step_target_temp");
    const duration = this._attr("step_duration_hours");
    const manual = this._attr("step_manual") || false;
    const startedAt = this._attr("started_at");
    const stepEnteredAt = this._attr("step_entered_at");
    const cfg = this._attr("config") || {};
    const climateState = cfg.climate_entity
      ? this._hass?.states[cfg.climate_entity]
      : null;
    const currentTemp = climateState?.attributes?.current_temperature ?? null;

    const activeHtml = active
      ? `
      <div class="active running">
        <div class="rh">
          <div><div class="rn">${name}</div><div class="rm">Started ${this._elapsed(startedAt)} ago</div></div>
          <span class="badge green">Active</span>
        </div>
        <div class="track">${this._track(step, total)}</div>
        <div class="slabel">Step ${step} of ${total}${label ? ": <strong>" + label + "</strong>" : ""}</div>
        ${manual ? '<div class="mbadge">\u270b Manual advance required</div>' : ""}
        <div class="stats">
          <div class="stat"><div class="sl">Current temp</div><div class="sv">${currentTemp != null && !isNaN(currentTemp) ? currentTemp + "\u00b0C" : "\u2014"}</div></div>
          <div class="stat"><div class="sl">Step elapsed</div><div class="sv">${this._elapsed(stepEnteredAt)}</div></div>
          <div class="stat"><div class="sl">Duration</div><div class="sv">${duration != null ? duration + "h" : "\u2014"}</div></div>
          <div class="stat"><div class="sl">Setpoint</div><div class="sv">${targetTemp != null ? targetTemp + "\u00b0C" : "\u2014"}</div></div>
        </div>
        <div class="actions">
          <button class="btn" id="btn-advance">Advance step</button>
          <button class="btn" id="btn-stop">Stop</button>
        </div>
      </div>`
      : `
      <div class="active"><div class="idle">No active fermentation. Launch a schedule from the library below.</div></div>`;

    const activeScheduleId = this._attr("schedule_id");
    const libHtml =
      this._scheduleList.length > 0
        ? this._scheduleList
            .map((s, i) => {
              const isRunning = active && s.id === activeScheduleId;
              return `
          ${i > 0 ? '<div class="ldiv"></div>' : ""}
          <div class="lrow">
            <div class="li">
              <div class="ln">${s.name}${isRunning ? ' <span class="running-badge">Running</span>' : ""}</div>
              <div class="lm">${s.step_count} step${s.step_count !== 1 ? "s" : ""}${s.yeast ? " \u00b7 " + s.yeast : ""}${s.original_gravity ? " \u00b7 OG " + s.original_gravity : ""}${s.target_gravity ? " \u2192 FG " + s.target_gravity : ""}</div>
            </div>
            <div class="la">
              ${!active ? `<button class="btn sm primary" data-launch="${s.id}" data-name="${s.name}">Launch</button>` : ""}
              <button class="btn sm" data-edit="${s.id}">Edit</button>
              ${!isRunning ? `<button class="btn sm do" data-del="${s.id}" data-name="${s.name}">Delete</button>` : ""}
            </div>
          </div>`;
            })
            .join("")
        : '<div class="empty">No schedules yet. Create one below.</div>';

    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <div class="card">
        <div class="sec"><span>Active fermentations</span><div style="display:flex;gap:8px"><button id="btn-logs" class="cfg" title="Run logs">&#128220;</button><button id="btn-cfg" class="cfg" title="Configure">&#9881;</button></div></div>
        ${activeHtml}
        <div class="div"></div>
        <div class="sec">Schedule library</div>
        <div class="lib">${libHtml}<button class="btn new" id="btn-new">+ New schedule</button></div>
      </div>
      <div class="modal-overlay"><div class="modal-content"></div></div>`;

    this.shadowRoot
      .getElementById("btn-advance")
      ?.addEventListener("click", () =>
        this._call("brewflow", "advance", { advance_method: "manual" }),
      );
    this.shadowRoot
      .getElementById("btn-stop")
      ?.addEventListener("click", () => this._confirmStop());
    this.shadowRoot
      .getElementById("btn-new")
      ?.addEventListener("click", () => this._newSchedule());
    this.shadowRoot.getElementById("btn-cfg")?.addEventListener("click", () => {
      this._view = "config";
      this._renderConfig();
    });
    this.shadowRoot
      .getElementById("btn-logs")
      ?.addEventListener("click", () => {
        this._view = "logs";
        this._call("brewflow", "list_runs", {});
        setTimeout(() => this._renderLogs(), 300);
      });

    this.shadowRoot
      .querySelectorAll("[data-launch]")
      .forEach((el) =>
        el.addEventListener("click", () =>
          this._confirmLaunch(el.dataset.launch, el.dataset.name),
        ),
      );
    this.shadowRoot
      .querySelectorAll("[data-del]")
      .forEach((el) =>
        el.addEventListener("click", () =>
          this._confirmDelete(el.dataset.del, el.dataset.name),
        ),
      );
    this.shadowRoot
      .querySelectorAll("[data-edit]")
      .forEach((el) =>
        el.addEventListener("click", () => this._loadForEdit(el.dataset.edit)),
      );
  }

  _renderLogs() {
    const runs = this._runs;
    const activeRunId = this._attr("run_id");

    const runHtml =
      runs.length > 0
        ? runs
            .map((r) => {
              const isActive = r.status === "active";
              const isOrphaned = isActive && r.id !== activeRunId;
              const statusCls =
                r.status === "complete"
                  ? "green"
                  : isActive
                    ? "green"
                    : "amber";
              const statusLabel =
                r.status === "complete"
                  ? "Complete"
                  : isActive
                    ? "Active"
                    : "Stopped";
              const duration =
                r.started_at && r.completed_at
                  ? Math.round(
                      (new Date(r.completed_at) - new Date(r.started_at)) /
                        86400000,
                    ) + "d"
                  : r.started_at
                    ? this._elapsed(r.started_at) + " (ongoing)"
                    : "—";
              const steps = r.step_log || [];
              return `
        <div class="run-card">
          <div class="run-card-header" data-toggle="${r.id}" style="cursor:pointer">
            <div>
              <div class="rc-name">${r.schedule_name}${isOrphaned ? ' <span class="orphan-badge">Orphaned</span>' : ""}</div>
              <div class="rc-meta">${r.started_at ? new Date(r.started_at).toLocaleDateString() : ""} · ${duration}${r.batch_size_litres ? " · " + r.batch_size_litres + "L" : ""}</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px">
              <span class="badge ${statusCls}">${statusLabel}</span>
              <span class="tarrow" id="arrow-${r.id}">▾</span>
            </div>
          </div>
          <div class="step-log" id="log-${r.id}" style="display:none;margin-top:10px">
            ${steps
              .map((s) => {
                const entered = s.entered_at
                  ? new Date(s.entered_at).toLocaleString([], {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })
                  : "";
                const dur =
                  s.entered_at && s.exited_at
                    ? Math.round(
                        (new Date(s.exited_at) - new Date(s.entered_at)) /
                          3600000,
                      ) + "h"
                    : s.entered_at
                      ? "ongoing"
                      : "";
                const dotCls = s.exited_at ? "done" : "cur";
                const meta = [
                  entered,
                  dur ? dur : "",
                  s.temperature_set != null ? s.temperature_set + "°C" : "",
                  s.advance_method || "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  '<div class="log-step">' +
                  '<div class="log-dot ' +
                  dotCls +
                  '"></div>' +
                  '<div class="log-info">' +
                  '<span class="log-label">Step ' +
                  s.step_index +
                  ": " +
                  (s.label || "") +
                  "</span>" +
                  '<span class="log-meta">' +
                  meta +
                  "</span>" +
                  "</div></div>"
                );
              })
              .join("")}
            <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--divider-color,#eee);display:flex;gap:8px">
              ${isOrphaned ? `<button class="btn sm primary" data-clear="${r.id}">Clear orphaned state</button>` : ""}
              <button class="btn sm do" data-delrun="${r.id}">Delete log</button>
            </div>
          </div>
        </div>`;
            })
            .join("")
        : '<div class="empty">No runs yet.</div>';

    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <div class="card">
        <div class="vh">
          <button class="back" id="btn-back">← Back</button>
          <span class="vt">Run logs</span>
          <span></span>
        </div>
        <div class="vb">${runHtml}</div>
      </div>`;

    this.shadowRoot
      .getElementById("btn-back")
      ?.addEventListener("click", () => {
        this._view = "main";
        this._renderMain();
      });

    this.shadowRoot.querySelectorAll("[data-toggle]").forEach((el) => {
      el.addEventListener("click", () => {
        const id = el.dataset.toggle;
        const log = this.shadowRoot.getElementById("log-" + id);
        const arrow = this.shadowRoot.getElementById("arrow-" + id);
        if (log) {
          const open = log.style.display !== "none";
          log.style.display = open ? "none" : "block";
          if (arrow) arrow.textContent = open ? "▾" : "▴";
        }
      });
    });

    this.shadowRoot.querySelectorAll("[data-delrun]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (confirm("Delete this run log? This cannot be undone.")) {
          this._call("brewflow", "delete_run", { run_id: el.dataset.delrun });
          setTimeout(() => this._call("brewflow", "list_runs", {}), 300);
        }
      });
    });

    this.shadowRoot.querySelectorAll("[data-clear]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (
          confirm(
            "Clear orphaned run state? This will mark the run as stopped.",
          )
        ) {
          this._call("brewflow", "clear_state", {});
          setTimeout(() => this._call("brewflow", "list_runs", {}), 300);
        }
      });
    });
  }

  async _loadForEdit(scheduleId) {
    const schedule = await new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(null), 3000);
      this._hass.connection.subscribeEvents((event) => {
        if (
          event.event_type === "brewflow_schedule_loaded" &&
          event.data.schedule_id === scheduleId
        ) {
          clearTimeout(timeout);
          resolve(event.data.schedule);
        }
      });
      this._call("brewflow", "get_schedule", { schedule_id: scheduleId });
    });
    if (schedule) {
      this._builder = schedule;
      this._view = "builder";
      this._renderBuilder();
    }
  }

  // ── Config view ───────────────────────────────────────────

  _renderConfig() {
    const cfg = this._attr("config") || {};
    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <div class="card">
        <div class="vh">
          <button class="back" id="btn-back">\u2190 Back</button>
          <span class="vt">Configuration</span>
          <button class="btn sm primary" id="btn-save">Save</button>
        </div>
        <div class="vb">
          <div class="field">
            <label class="fl">Climate entity ID</label>
            <input class="fi" id="f-climate" type="text" placeholder="climate.my_thermostat" value="${cfg.climate_entity || ""}">
            <div class="fh">Entity ID of your temperature controller (Inkbird, STC-1000, etc.)</div>
          </div>
          <div class="field" style="margin-top:14px">
            <label class="fl">Notify target</label>
            <input class="fi" id="f-notify" type="text" placeholder="notify.mobile_app_my_phone" value="${cfg.notify_target || ""}">
            <div class="fh">Notify service for step notifications</div>
          </div>
        </div>
      </div>`;
    this.shadowRoot
      .getElementById("btn-back")
      ?.addEventListener("click", () => {
        this._view = "main";
        this._renderMain();
      });
    this.shadowRoot
      .getElementById("btn-save")
      ?.addEventListener("click", () => {
        this._call("brewflow", "set_config", {
          climate_entity: this.shadowRoot
            .getElementById("f-climate")
            .value.trim(),
          notify_target: this.shadowRoot
            .getElementById("f-notify")
            .value.trim(),
        });
        this._view = "main";
        setTimeout(() => this._renderMain(), 300);
      });
  }

  // ── Builder ───────────────────────────────────────────────

  _newSchedule() {
    this._builder = {
      id: generateUUID(),
      name: "",
      yeast: "",
      batch_size_litres: null,
      original_gravity: null,
      target_gravity: null,
      steps: [],
    };
    this._view = "builder";
    this._renderBuilder();
  }

  _renderBuilder() {
    const s = this._builder;
    this.shadowRoot.innerHTML = `
      <style>${this._css()}</style>
      <div class="card">
        <div class="vh">
          <button class="back" id="btn-back">\u2190 Back</button>
          <span class="vt">${s.name || "New schedule"}</span>
          <button class="btn sm primary" id="btn-save">Save</button>
        </div>
        <div class="vb">
          <div class="sec" style="padding:0 0 10px">Schedule details</div>
          <div class="fg2">
            <div class="field w2"><label class="fl">Name</label><input class="fi" id="fn" type="text" placeholder="e.g. Belgian Stout" value="${s.name || ""}"></div>
            <div class="field w2"><label class="fl">Yeast</label><input class="fi" id="fy" type="text" placeholder="e.g. Wyeast BE-256" value="${s.yeast || ""}"></div>
            <div class="field"><label class="fl">Batch size (L)</label><input class="fi" id="fb" type="number" placeholder="19" value="${s.batch_size_litres || ""}"></div>
            <div class="field"><label class="fl">Original gravity</label><input class="fi" id="fog" type="number" step="0.001" placeholder="1.068" value="${s.original_gravity || ""}"></div>
            <div class="field"><label class="fl">Target FG</label><input class="fi" id="ffg" type="number" step="0.001" placeholder="1.012" value="${s.target_gravity || ""}"></div>
          </div>
          <div class="sec" style="padding:16px 0 10px">Steps <span class="sc">${s.steps.length} step${s.steps.length !== 1 ? "s" : ""}</span></div>
          <div id="sl">${s.steps.map((st, i) => this._stepCard(st, i, s.steps.length)).join("")}</div>
          <button class="btn new" id="btn-add">+ Add step</button>
        </div>
      </div>`;
    this._bindBuilder();
  }

  _stepCard(step, i, total) {
    return `
      <div class="sc">
        <div class="sch"><span class="scn">Step ${i + 1}</span>
          <div class="sca">
            <button class="ib" data-up="${i}" ${i === 0 ? "disabled" : ""}>\u2191</button>
            <button class="ib" data-dn="${i}" ${i === total - 1 ? "disabled" : ""}>\u2193</button>
            <button class="ib dx" data-rm="${i}">\u2715</button>
          </div>
        </div>
        <div class="fg2">
          <div class="field w2"><label class="fl">Label</label><input class="fi sf" data-i="${i}" data-f="label" type="text" placeholder="e.g. Primary fermentation" value="${step.label || ""}"></div>
          <div class="field"><label class="fl">Temperature (\u00b0C)</label><input class="fi sf" data-i="${i}" data-f="temperature" type="number" step="0.5" placeholder="18.0" value="${step.temperature != null ? step.temperature : ""}"></div>
          <div class="field"><label class="fl">Duration (hours)</label><input class="fi sf" data-i="${i}" data-f="duration_hours" type="number" placeholder="24" value="${step.duration_hours != null ? step.duration_hours : ""}"></div>
        </div>
        <div class="field" style="margin-top:8px"><label class="fl">Notification message</label><input class="fi sf" data-i="${i}" data-f="notify_message" type="text" placeholder="Message sent when this step starts" value="${step.notify_message || ""}"></div>
        <label class="tog" style="margin-top:10px"><input type="checkbox" class="sf" data-i="${i}" data-f="manual_advance_only" ${step.manual_advance_only ? "checked" : ""}> Manual advance only</label>
      </div>`;
  }

  _bindBuilder() {
    const sr = this.shadowRoot;
    const s = this._builder;

    sr.getElementById("btn-back")?.addEventListener("click", () => {
      this._view = "main";
      this._renderMain();
    });
    sr.getElementById("btn-save")?.addEventListener("click", () =>
      this._saveSchedule(),
    );
    sr.getElementById("btn-add")?.addEventListener("click", () => {
      s.steps.push({
        id: generateUUID(),
        order: s.steps.length + 1,
        label: "",
        temperature: null,
        duration_hours: null,
        manual_advance_only: false,
        notify_on_entry: true,
        notify_message: "",
        notes: "",
        gravity_checkpoint: {
          enabled: false,
          source: null,
          target_gravity: null,
          readings: [],
        },
      });
      this._renderBuilder();
    });

    sr.getElementById("fn")?.addEventListener(
      "input",
      (e) => (s.name = e.target.value),
    );
    sr.getElementById("fy")?.addEventListener(
      "input",
      (e) => (s.yeast = e.target.value),
    );
    sr.getElementById("fb")?.addEventListener(
      "input",
      (e) =>
        (s.batch_size_litres = e.target.value
          ? parseFloat(e.target.value)
          : null),
    );
    sr.getElementById("fog")?.addEventListener(
      "input",
      (e) =>
        (s.original_gravity = e.target.value
          ? parseFloat(e.target.value)
          : null),
    );
    sr.getElementById("ffg")?.addEventListener(
      "input",
      (e) =>
        (s.target_gravity = e.target.value ? parseFloat(e.target.value) : null),
    );

    sr.querySelectorAll(".sf").forEach((el) => {
      el.addEventListener(el.type === "checkbox" ? "change" : "input", (e) => {
        const i = parseInt(e.target.dataset.i),
          f = e.target.dataset.f;
        const v =
          e.target.type === "checkbox" ? e.target.checked : e.target.value;
        s.steps[i][f] =
          f === "temperature" || f === "duration_hours"
            ? v === ""
              ? null
              : parseFloat(v)
            : v;
      });
    });

    sr.querySelectorAll("[data-up]").forEach((el) =>
      el.addEventListener("click", () => {
        const i = parseInt(el.dataset.up);
        if (i > 0) {
          [s.steps[i], s.steps[i - 1]] = [s.steps[i - 1], s.steps[i]];
          this._renderBuilder();
        }
      }),
    );
    sr.querySelectorAll("[data-dn]").forEach((el) =>
      el.addEventListener("click", () => {
        const i = parseInt(el.dataset.dn);
        if (i < s.steps.length - 1) {
          [s.steps[i], s.steps[i + 1]] = [s.steps[i + 1], s.steps[i]];
          this._renderBuilder();
        }
      }),
    );
    sr.querySelectorAll("[data-rm]").forEach((el) =>
      el.addEventListener("click", () => {
        s.steps.splice(parseInt(el.dataset.rm), 1);
        s.steps.forEach((st, idx) => (st.order = idx + 1));
        this._renderBuilder();
      }),
    );
  }

  async _saveSchedule() {
    if (!this._builder.name.trim()) {
      alert("Please enter a schedule name.");
      return;
    }
    const now = new Date().toISOString();
    if (!this._builder.created_at) this._builder.created_at = now;
    this._builder.updated_at = now;
    this._builder.steps.forEach((st, i) => (st.order = i + 1));
    await this._call("brewflow", "save_schedule", { schedule: this._builder });
    this._builder = null;
    this._view = "main";
    setTimeout(() => this._renderMain(), 300);
  }

  // ── CSS ───────────────────────────────────────────────────

  _css() {
    return `
      :host{display:block;font-family:var(--primary-font-family,sans-serif)}
      *{box-sizing:border-box;margin:0;padding:0}
      .card{background:var(--card-background-color,#fff);border-radius:12px;overflow:hidden}
      .sec{font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--secondary-text-color);padding:18px 20px 10px;display:flex;align-items:center;justify-content:space-between}
      .cfg{background:none;border:none;cursor:pointer;color:var(--secondary-text-color);font-size:16px;padding:2px;line-height:1}
      .cfg:hover{color:var(--primary-text-color)}
      .active{border:1.5px solid var(--divider-color,#e0e0e0);border-radius:10px;margin:0 16px 16px;padding:16px}
      .active.running{border-color:#1d9e75;border-left:4px solid #1d9e75}
      .rh{display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:12px}
      .rn{font-size:15px;font-weight:600;color:var(--primary-text-color)}
      .rm{font-size:12px;color:var(--secondary-text-color);margin-top:2px}
      .badge{font-size:11px;font-weight:600;padding:3px 10px;border-radius:20px}
      .badge.green{background:#e1f5ee;color:#0f6e56}
      .track{display:flex;align-items:center;margin:10px 0 8px}
      .dot{width:10px;height:10px;border-radius:50%;background:var(--divider-color,#ddd);flex-shrink:0}
      .dot.done{background:#1d9e75}
      .dot.active{background:#1d9e75}
      .line{flex:1;height:2px;background:var(--divider-color,#ddd)}
      .line.done{background:#1d9e75}
      .slabel{font-size:12px;color:var(--secondary-text-color);margin-bottom:8px}
      .slabel strong{color:var(--primary-text-color)}
      .mbadge{display:inline-block;font-size:11px;font-weight:600;padding:3px 10px;border-radius:20px;background:#faeeda;color:#854f0b;margin-bottom:10px}
      .stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:12px}
      .stat{background:var(--secondary-background-color,#f5f5f5);border-radius:8px;padding:9px 11px}
      .sl{font-size:11px;color:var(--secondary-text-color);margin-bottom:3px}
      .sv{font-size:14px;font-weight:600;color:var(--primary-text-color)}
      .idle{text-align:center;padding:24px;color:var(--secondary-text-color);font-size:13px}
      .div{height:1px;background:var(--divider-color,#e0e0e0)}
      .lib{padding:0 16px 16px}
      .lrow{display:flex;align-items:center;justify-content:space-between;padding:11px 0;gap:12px}
      .li{flex:1;min-width:0}
      .ln{font-size:14px;font-weight:600;color:var(--primary-text-color)}
      .lm{font-size:12px;color:var(--secondary-text-color);margin-top:2px}
      .la{display:flex;gap:6px;flex-shrink:0}
      .ldiv{height:1px;background:var(--divider-color,#e0e0e0)}
      .empty{color:var(--secondary-text-color);font-size:13px;padding:10px 0}
      .running-badge{font-size:10px;font-weight:600;padding:2px 7px;border-radius:20px;background:#e1f5ee;color:#0f6e56;vertical-align:middle;margin-left:6px}
      .btn{border:1px solid var(--divider-color,#ddd);background:transparent;border-radius:8px;padding:8px 16px;font-size:13px;font-weight:500;cursor:pointer;color:var(--primary-text-color);transition:background .15s}
      .btn:hover{background:var(--secondary-background-color,#f5f5f5)}
      .btn:disabled{opacity:.4;cursor:default}
      .btn.primary{background:#1d9e75;border-color:#1d9e75;color:#fff}
      .btn.primary:hover{background:#0f6e56}
      .btn.danger{background:#e24b4a;border-color:#e24b4a;color:#fff}
      .btn.danger:hover{background:#a32d2d}
      .btn.do{border-color:#e24b4a;color:#e24b4a}
      .btn.do:hover{background:#fcebeb}
      .btn.sm{padding:5px 11px;font-size:12px}
      .btn.new{width:100%;margin-top:10px;padding:9px;border-style:dashed;color:var(--secondary-text-color)}
      .btn.new:hover{background:var(--secondary-background-color,#f5f5f5);color:var(--primary-text-color)}
      .actions{display:flex;gap:8px;flex-wrap:wrap}
      .modal-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:9999;align-items:center;justify-content:center}
      .modal-overlay.open{display:flex}
      .modal-content{background:var(--card-background-color,#fff);border-radius:12px;width:90%;max-width:400px;overflow:hidden}
      .mh{display:flex;align-items:center;justify-content:space-between;padding:15px 18px;border-bottom:1px solid var(--divider-color,#eee)}
      .mt{font-size:14px;font-weight:600;color:var(--primary-text-color)}
      .mx{background:none;border:none;font-size:16px;cursor:pointer;color:var(--secondary-text-color)}
      .mb{padding:18px}
      .mn{font-size:13px;color:var(--secondary-text-color);line-height:1.5}
      .mf{display:flex;gap:8px;justify-content:flex-end;padding:12px 18px;border-top:1px solid var(--divider-color,#eee)}
      .vh{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--divider-color,#eee)}
      .vt{font-size:14px;font-weight:600;color:var(--primary-text-color)}
      .back{background:none;border:none;font-size:13px;cursor:pointer;color:var(--secondary-text-color)}
      .back:hover{color:var(--primary-text-color)}
      .vb{padding:16px 18px 20px}
      .field{display:flex;flex-direction:column;gap:4px}
      .fl{font-size:11px;color:var(--secondary-text-color);font-weight:500}
      .fh{font-size:11px;color:var(--secondary-text-color);margin-top:3px;opacity:.7}
      .fi{border:1px solid var(--divider-color,#ddd);border-radius:6px;padding:7px 10px;font-size:13px;color:var(--primary-text-color);background:var(--card-background-color,#fff);width:100%}
      .fi:focus{outline:none;border-color:#1d9e75}
      .fg2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
      .w2{grid-column:1/-1}
      .sc{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--secondary-text-color)}
      .sc-step{border:1px solid var(--divider-color,#ddd);border-radius:8px;padding:12px;margin-bottom:8px}
      .sc{border:1px solid var(--divider-color,#ddd);border-radius:8px;padding:12px;margin-bottom:8px}
      .sch{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
      .scn{font-size:11px;font-weight:600;color:var(--secondary-text-color);text-transform:uppercase;letter-spacing:.06em}
      .sca{display:flex;gap:4px}
      .ib{background:none;border:1px solid var(--divider-color,#ddd);border-radius:4px;padding:2px 7px;font-size:13px;cursor:pointer;color:var(--secondary-text-color)}
      .ib:hover{background:var(--secondary-background-color,#f5f5f5)}
      .ib:disabled{opacity:.3;cursor:default}
      .ib.dx:hover{background:#fcebeb;color:#e24b4a;border-color:#e24b4a}
      .tog{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--primary-text-color);cursor:pointer}
      .badge.amber{background:#faeeda;color:#854f0b}
      .run-card{border:1px solid var(--divider-color,#ddd);border-radius:8px;padding:14px;margin-bottom:10px}
      .run-card-header{display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:12px}
      .rc-name{font-size:14px;font-weight:600;color:var(--primary-text-color)}
      .rc-meta{font-size:12px;color:var(--secondary-text-color);margin-top:2px}
      .step-log{display:flex;flex-direction:column;gap:6px}
      .log-step{display:flex;align-items:flex-start;gap:10px}
      .log-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;margin-top:4px;background:var(--divider-color,#ddd)}
      .log-dot.done{background:#1d9e75}
      .log-dot.cur{background:#1d9e75;box-shadow:0 0 0 2px #e1f5ee}
      .log-info{display:flex;flex-direction:column;gap:1px}
      .log-label{font-size:13px;color:var(--primary-text-color)}
      .log-meta{font-size:11px;color:var(--secondary-text-color)}
      .orphan-badge{font-size:10px;font-weight:600;padding:2px 7px;border-radius:20px;background:#faeeda;color:#854f0b;vertical-align:middle;margin-left:6px}
      .tarrow{font-size:12px;color:var(--secondary-text-color)}
    `;
  }
}

customElements.define("brewflow-card", BrewflowCard);
