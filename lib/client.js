/**
 * dsh-wave-cheaper client half (web platform).
 *
 * Hand-authored in the official client-bundle wrapper format: the modules
 * node-half serves this file as /plugins/dsh-wave-cheaper/client.js and the
 * browser kernel executes the factory with a `require` that resolves against
 * the platform module table (react, …).
 *
 * It renders a compact status pill in the composer tool row
 * (`conversation.input.left`) fed by the host's same-origin
 * GET /wave/status endpoint, refreshing every 30s and on tab refocus.
 */
window.__ModuleLoader__.load({
  id: "dsh-wave-cheaper",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react = require("react");
    let react_jsx_runtime = require("react/jsx-runtime");

    //#region locales
    /** `wave` namespace dictionaries (the composer pill's copy). */
    const zh = {
      "chip.offpeak": "空闲",
      "chip.peak": "高峰",
      "chip.force-pause": "强制暂停",
      "chip.force-run": "强制运行",
      "chip.disabled": "已停用",
      "chip.parked": "已暂停",
      "chip.windows": "高峰窗口",
      "chip.local": "本地时间",
      "chip.next": "下次切换",
      "chip.override": "覆盖",
      "chip.none": "无"
    };
    const en = {
      "chip.offpeak": "off-peak",
      "chip.peak": "peak",
      "chip.force-pause": "paused",
      "chip.force-run": "forcing",
      "chip.disabled": "disabled",
      "chip.parked": "parked",
      "chip.windows": "windows",
      "chip.local": "local",
      "chip.next": "next",
      "chip.override": "override",
      "chip.none": "none"
    };
    //#endregion

    /** Required services: the slot registry and the locale registry. */
    const inject = ["slots", "locale"];

    /** Per-period visuals; colors use the theme's state alias variables. */
    const PERIODS = {
      "off-peak": {
        label: "chip.offpeak",
        color: "var(--dsw-alias-state-success-primary)"
      },
      "peak": {
        label: "chip.peak",
        color: "var(--dsw-alias-state-error-primary)"
      },
      "force-pause": {
        label: "chip.force-pause",
        color: "var(--dsw-alias-state-warn-primary)"
      },
      "force-run": {
        label: "chip.force-run",
        color: "var(--dsw-alias-state-business-primary)"
      }
    };

    const DISABLED_COLOR = "#8b949e";

    /** One-line tooltip detail for the pill. */
    function detailOf(status, t) {
      const windows = Array.isArray(status.windows) && status.windows.length > 0 ? status.windows.join(", ") : t("chip.none");
      const next = status.nextTransition || t("chip.none");
      const parked = Number.isFinite(status.parked) ? String(status.parked) : "0";
      const lines = [
        "dsh-wave-cheaper",
        t("chip.windows") + ": " + windows,
        t("chip.local") + ": " + status.localTime + " (" + status.timezone + ")",
        t("chip.next") + ": " + next,
        t("chip.override") + ": " + status.override,
        t("chip.parked") + ": " + parked
      ];
      return lines.join("\n");
    }

    /** The compact status pill rendered in the composer tool row. */
    function WaveChip({ t }) {
      const [status, setStatus] = react.useState(null);
      const [failed, setFailed] = react.useState(false);

      const refresh = react.useCallback(() => {
        fetch("/wave/status", { cache: "no-store" })
          .then((res) => {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then((data) => {
            setStatus(data);
            setFailed(false);
          })
          .catch(() => {
            setFailed(true);
          });
      }, []);

      react.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 30000);
        const onVisible = () => {
          if (document.visibilityState === "visible") refresh();
        };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
          clearInterval(timer);
          document.removeEventListener("visibilitychange", onVisible);
        };
      }, [refresh]);

      // Route unreachable (e.g. non-web profile): stay silent.
      if (failed) return null;
      if (status === null) return null;
      if (status.enabled === false) {
        return react_jsx_runtime.jsx("span", {
          role: "status",
          title: "dsh-wave-cheaper",
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
            lineHeight: "20px",
            whiteSpace: "nowrap",
            color: "var(--dsw-alias-label-secondary)"
          },
          children: [
            react_jsx_runtime.jsx("span", {
              "aria-hidden": true,
              style: {
                width: 8,
                height: 8,
                borderRadius: "50%",
                background: DISABLED_COLOR,
                flex: "none"
              }
            }),
            t("chip.disabled")
          ]
        });
      }

      const meta = PERIODS[status.period] || PERIODS["off-peak"];
      const parked = Number.isFinite(status.parked) ? status.parked : 0;
      const children = [
        react_jsx_runtime.jsx("span", {
          "aria-hidden": true,
          style: {
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: meta.color,
            flex: "none"
          }
        }),
        t(meta.label)
      ];
      if (parked > 0) {
        children.push(
          react_jsx_runtime.jsx("span", {
            style: { opacity: 0.85 },
            children: "· " + String(parked)
          })
        );
      }
      return react_jsx_runtime.jsx("span", {
        role: "status",
        title: detailOf(status, t),
        style: {
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          fontSize: 12,
          lineHeight: "20px",
          whiteSpace: "nowrap",
          color: "var(--dsw-alias-label-secondary)"
        },
        children
      });
    }

    /**
     * Client plugin body: register the pill over the conversation input seat.
     * @param ctx - client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register("wave", { zh, en }), "dsh-wave-cheaper: dictionaries");
      ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
        name: "conversation.input.left",
        id: "wave-cheaper",
        order: 5,
        locale: "wave"
      }, WaveChip));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
