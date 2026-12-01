import { IInputs, IOutputs } from "./generated/ManifestTypes";

type TimerStatus = "idle" | "running" | "paused" | "stopped";
type TimerAction = "start" | "pause" | "resume" | "stop";

interface TimerState {
    elapsedMs: number;
    startedAt: number | null;
    firstStartedAt: number | null;
    status: TimerStatus;
    completionWritten: boolean;
}

interface Settings {
    table: string;
    statusColumn: string;
    statusValue: number;
    completedColumn: string;
    thresholdMs: number;
}

export class RecordTimer implements ComponentFramework.StandardControl<IInputs, IOutputs> {
    private context!: ComponentFramework.Context<IInputs>;
    private notifyOutputChanged!: () => void;
    private container!: HTMLDivElement;
    private display!: HTMLDivElement;
    private statusLabel!: HTMLSpanElement;
    private startLabel!: HTMLDivElement;
    private feedback!: HTMLDivElement;
    private startButton!: HTMLButtonElement;
    private pauseButton!: HTMLButtonElement;
    private resumeButton!: HTMLButtonElement;
    private stopButton!: HTMLButtonElement;

    private timer: TimerState = this.blank();
    private currentSerialized = "";
    private lastInput: string | null = null;
    private awaitingEcho = false;
    private createdOn: Date | null = null;
    private disabled = false;
    private busy = false;
    private checking = false;
    private destroyed = false;
    private tickId: number | undefined;
    private retryAfter = 0;
    private message = "";
    private messageIsError = false;

    public init(
        context: ComponentFramework.Context<IInputs>,
        notifyOutputChanged: () => void,
        _state: ComponentFramework.Dictionary,
        container: HTMLDivElement
    ): void {
        this.context = context;
        this.notifyOutputChanged = notifyOutputChanged;
        this.container = container;
        const raw = context.parameters.timerState.raw ?? null;
        this.lastInput = raw;
        this.currentSerialized = raw ?? "";
        this.timer = this.parse(raw);
        this.createdOn = context.parameters.createdOn.raw ?? null;
        this.disabled = context.mode.isControlDisabled;

        const root = document.createElement("section");
        root.className = "crm-timer-card";
        const title = document.createElement("h3");
        title.className = "crm-timer-title";
        title.textContent = "Record Timer";
        this.display = document.createElement("div");
        this.display.className = "crm-timer-display";
        this.display.setAttribute("role", "timer");
        this.display.setAttribute("aria-label", "Elapsed time");
        this.startLabel = document.createElement("div");
        this.startLabel.className = "crm-timer-start-time";
        this.statusLabel = document.createElement("span");
        this.statusLabel.className = "crm-timer-status";
        const actions = document.createElement("div");
        actions.className = "crm-timer-actions";
        this.startButton = this.button("Start", "start", () => { void this.action("start"); });
        this.pauseButton = this.button("Pause", "pause", () => { void this.action("pause"); });
        this.resumeButton = this.button("Resume", "resume", () => { void this.action("resume"); });
        this.stopButton = this.button("Stop", "stop", () => { void this.action("stop"); });
        actions.append(this.startButton, this.pauseButton, this.resumeButton, this.stopButton);
        this.feedback = document.createElement("div");
        this.feedback.className = "crm-timer-message";
        this.feedback.setAttribute("role", "status");
        root.append(title, this.display, this.startLabel, this.statusLabel, actions, this.feedback);
        this.container.appendChild(root);
        this.tickId = window.setInterval(() => {
            this.render();
            void this.checkCompletion();
        }, 1000);
        this.render();
        void this.checkCompletion();
    }

    public updateView(context: ComponentFramework.Context<IInputs>): void {
        this.context = context;
        this.createdOn = context.parameters.createdOn.raw ?? null;
        this.disabled = context.mode.isControlDisabled;
        const incoming = context.parameters.timerState.raw ?? null;
        if (this.awaitingEcho) {
            if (incoming === this.currentSerialized) {
                this.awaitingEcho = false;
                this.lastInput = incoming;
            }
        } else if (!this.busy && !this.checking && incoming !== this.lastInput) {
            this.lastInput = incoming;
            this.currentSerialized = incoming ?? "";
            this.timer = this.parse(incoming);
        }
        this.render();
        void this.checkCompletion();
    }

    public getOutputs(): IOutputs {
        return this.currentSerialized ? { timerState: this.currentSerialized } : {};
    }

    public destroy(): void {
        this.destroyed = true;
        if (this.tickId !== undefined) window.clearInterval(this.tickId);
        this.container.replaceChildren();
    }

    private blank(): TimerState {
        return { elapsedMs: 0, startedAt: null, firstStartedAt: null,
            status: "idle", completionWritten: false };
    }

    private parse(raw: string | null): TimerState {
        if (!raw) return this.blank();
        try {
            const parsed: unknown = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object") return this.blank();
            const obj = parsed as Record<string, unknown>;
            const statuses: TimerStatus[] = ["idle", "running", "paused", "stopped"];
            const status = statuses.indexOf(obj.status as TimerStatus) >= 0
                ? obj.status as TimerStatus : "idle";
            const elapsed = typeof obj.elapsedMs === "number" && Number.isFinite(obj.elapsedMs)
                ? Math.max(0, obj.elapsedMs) : 0;
            const started = typeof obj.startedAt === "number" && Number.isFinite(obj.startedAt) && obj.startedAt > 0
                ? obj.startedAt : null;
            const first = typeof obj.firstStartedAt === "number" && Number.isFinite(obj.firstStartedAt) && obj.firstStartedAt > 0
                ? obj.firstStartedAt : null;
            return {
                elapsedMs: elapsed,
                startedAt: status === "running" ? started : null,
                firstStartedAt: first,
                status: status === "running" && started === null ? "paused" : status,
                completionWritten: obj.completionWritten === true
            };
        } catch {
            return this.blank();
        }
    }

    private settings(): Settings | null {
        const p = this.context.parameters;
        const table = (p.tableLogicalName.raw ?? "").trim();
        const statusColumn = (p.stopStatusLogicalName.raw ?? "").trim();
        const statusValue = p.stopChoiceValue.raw;
        const completedColumn = (p.completionBooleanLogicalName.raw ?? "").trim();
        const hours = p.completionHours.raw;
        const logicalName = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
        if (!logicalName.test(table) || !logicalName.test(statusColumn) ||
            !logicalName.test(completedColumn) || typeof statusValue !== "number" ||
            !Number.isInteger(statusValue) || typeof hours !== "number" ||
            !Number.isFinite(hours) || hours <= 0 || statusColumn === completedColumn) return null;
        return { table, statusColumn, statusValue, completedColumn, thresholdMs: hours * 3600000 };
    }

    private get recordId(): string {
        // NOTE: Undocumented host fallback, NOT a Microsoft-supported PCF API.
        // Microsoft-supported production solution: configure an ID input property
        // bound to the primary key, or use a server-side update architecture.
        const mode = this.context.mode as typeof this.context.mode & {
            contextInfo?: { entityId?: string };
        };
        const maybeId = mode.contextInfo && mode.contextInfo.entityId
            ? mode.contextInfo.entityId.replace(/[{}]/g, "").trim() : "";
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(maybeId)
            ? maybeId : "";
    }

    private elapsed(s: TimerState = this.timer): number {
        return s.elapsedMs + (s.status === "running" && s.startedAt !== null
            ? Math.max(0, Date.now() - s.startedAt) : 0);
    }

    private publish(): void {
        this.currentSerialized = JSON.stringify(this.timer);
        this.awaitingEcho = true;
        this.lastInput = this.currentSerialized;
        this.notifyOutputChanged();
    }

    private button(label: string, kind: string, callback: () => void): HTMLButtonElement {
        const el = document.createElement("button");
        el.type = "button";
        el.textContent = label;
        el.className = "crm-timer-btn crm-timer-" + kind;
        el.addEventListener("click", callback);
        return el;
    }

    private async action(name: TimerAction): Promise<void> {
        if (this.disabled || this.busy || this.checking || !this.createdOn) return;
        const config = this.settings();
        if (!config) {
            this.show("Required PCF properties are missing or invalid. Configure them in the form designer.", true);
            return;
        }
        const next: TimerState = { ...this.timer };
        const now = Date.now();
        if (name === "start" && next.status === "idle") {
            next.elapsedMs = 0;
            next.startedAt = now;
            next.firstStartedAt = now;
            next.status = "running";
        } else if (name === "pause" && next.status === "running") {
            next.elapsedMs = this.elapsed(next);
            next.startedAt = null;
            next.status = "paused";
        } else if (name === "resume" && next.status === "paused") {
            next.startedAt = now;
            next.status = "running";
        } else if (name === "stop" && (next.status === "running" || next.status === "paused")) {
            next.elapsedMs = this.elapsed(next);
            next.startedAt = null;
            next.status = "stopped";
        } else return;

        if (name !== "stop") {
            this.timer = next;
            this.publish();
            this.show("Form Saving still user can click on save Button and close form..", false);
            void this.checkCompletion();
            return;
        }

        // Do not claim a Stop success if the Choice update fails.
        if (!this.recordId) {
            this.show("Stop update blocked: record GUID unavailable in this PCF host. A supported record-ID input binding is required for reliable Dataverse updates.", true);
            return;
        }

        this.busy = true;
        this.render();
        try {
            const fields: Record<string, number | boolean> = {};
            fields[config.statusColumn] = config.statusValue;
            if (!next.completionWritten && this.elapsed(next) >= config.thresholdMs) {
                fields[config.completedColumn] = true;
            }
            await this.context.webAPI.updateRecord(config.table, this.recordId, fields);
            if (this.destroyed) return;
            if (fields[config.completedColumn] === true) next.completionWritten = true;
            this.timer = next;
            this.publish();
            this.show("Form Saving still user can click on save Button and close form.", false);
        } catch (error: unknown) {
            if (!this.destroyed) this.show("Stop update failed: " + this.errorText(error), true);
        } finally {
            this.busy = false;
            if (!this.destroyed) this.render();
        }
    }

    private async checkCompletion(): Promise<void> {
        if (this.destroyed || this.busy || this.checking || this.disabled || !this.createdOn ||
            this.timer.completionWritten || this.timer.status !== "running" ||
            Date.now() < this.retryAfter) return;
        const config = this.settings();
        if (!config || this.elapsed() < config.thresholdMs) return;
        const id = this.recordId;
        if (!id) {
            this.show("Completion threshold reached, but Boolean update failed: current record GUID unavailable. Configure a supported record-ID binding.", true);
            this.retryAfter = Date.now() + 60000;
            return;
        }
        this.checking = true;
        try {
            const values: Record<string, boolean> = {};
            values[config.completedColumn] = true;
            await this.context.webAPI.updateRecord(config.table, id, values);
            if (this.destroyed) return;
            this.timer.completionWritten = true;
            this.publish();
            this.show("Form Saving still user can click on save Button and close form.", false);
        } catch (error: unknown) {
            if (!this.destroyed) {
                this.retryAfter = Date.now() + 60000;
                this.show("Completion update failed: " + this.errorText(error), true);
            }
        } finally {
            this.checking = false;
            if (!this.destroyed) this.render();
        }
    }

    private errorText(e: unknown): string {
        return e instanceof Error ? e.message : String(e);
    }

    private show(value: string, isError: boolean): void {
        this.message = value;
        this.messageIsError = isError;
        this.render();
    }

    private format(milliseconds: number): string {
        const sec = Math.floor(Math.max(0, milliseconds) / 1000);
        const hours = Math.floor(sec / 3600);
        const minutes = Math.floor((sec % 3600) / 60);
        const seconds = sec % 60;
        const pad = (n: number): string => n < 10 ? "0" + n : String(n);
        return pad(hours) + ":" + pad(minutes) + ":" + pad(seconds);
    }

    private render(): void {
        this.display.textContent = this.format(this.elapsed());
        const labels: Record<TimerStatus, string> = {
            idle: "Not started", running: "Running", paused: "Paused", stopped: "Stopped"
        };
        this.statusLabel.textContent = labels[this.timer.status];
        this.statusLabel.className = "crm-timer-status crm-timer-status-" + this.timer.status;
        this.startLabel.textContent = !this.createdOn
            ? "Created On is required. Save the record first."
            : this.timer.firstStartedAt
                ? "First started: " + new Date(this.timer.firstStartedAt).toLocaleString()
                : "Ready to start";
        this.startButton.hidden = this.timer.status !== "idle";
        this.pauseButton.hidden = this.timer.status !== "running";
        this.resumeButton.hidden = this.timer.status !== "paused";
        this.stopButton.hidden = this.timer.status !== "running" && this.timer.status !== "paused";
        const prevent = this.disabled || this.busy || this.checking || !this.createdOn || !this.settings();
        this.startButton.disabled = !!prevent;
        this.pauseButton.disabled = !!prevent;
        this.resumeButton.disabled = !!prevent;
        this.stopButton.disabled = !!prevent;
        this.feedback.textContent = this.message || (!this.settings()
            ? "Timer configuration is incomplete. Ask the app maker to set PCF input properties."
            : "");
        this.feedback.className = "crm-timer-message" + (this.messageIsError ? " crm-timer-error" : "");
    }
}
