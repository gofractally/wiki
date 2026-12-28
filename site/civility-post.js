// One pending warning, owned by the app plugin. The editor retains the draft.
(async () => {
    "use strict";
    const { account, clientPlugin, siblingUrl } = await import("/common/common-lib.js");
    await account.ready;
    const plugin = clientPlugin();
    if (typeof plugin.callAs !== "function" || typeof HTMLDialogElement === "undefined" ||
        typeof HTMLDialogElement.prototype.showModal !== "function") return;

    const categories = ["profanity", "insults", "threats", "hate", "violence", "sexual content", "toxicity", "harassment"];
    const levels = ["", "some", "many", "most"];
    let active;
    const owns = owner => owner && owner === account.current && owner === plugin.state().user;

    function dismiss() {
        if (!active) return;
        const { dialog, timer } = active;
        active = undefined;
        clearTimeout(timer);
        dialog.close();
        dialog.remove();
    }

    function warn({ id, owner, level, categories: mask, scope }) {
        if (!owns(owner) || typeof id !== "string" || !id || active?.id === id) return;
        const answer = proceed => plugin.callAs(owner, "civility_answer", { id, proceed }).catch(() => false);
        // A second operation cannot reuse, or replace, the first one's consent.
        if (active || !Number.isInteger(level) || level < 1 || level > 3 || !Number.isInteger(mask)) {
            void answer(false);
            return;
        }
        const hits = categories.filter((_, i) => mask & (1 << i));
        const why = hits.length ? new Intl.ListFormat("en").format(hits) : "potentially sensitive language";
        let [noun, verb] = ["post", "Post"];
        if (scope === "message" || scope === "mail") [noun, verb] = ["message", "Send"];
        else if (scope === "page") [noun, verb] = ["page", "Publish"];
        else if (scope === "comment") noun = "comment";
        else if (["group", "team", "channel", "community", "category", "space", "title"].includes(scope)) {
            [noun, verb] = ["change", "Save"];
        }

        const dialog = document.createElement("dialog");
        dialog.className = "civility-post";
        dialog.setAttribute("aria-labelledby", "civility-post-title");
        dialog.setAttribute("aria-describedby", "civility-post-reason civility-post-question civility-post-note");
        dialog.innerHTML = `
            <div class="cp-label">
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M8 19H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6l-6 4zM12 7v4m0 3v.1"/>
                </svg>
                Civility
            </div>
            <h2 id="civility-post-title">Check your wording</h2>
            <p id="civility-post-reason"></p>
            <p id="civility-post-question"></p>
            <div class="cp-details">
                <p id="civility-post-note">This estimate compares strict, standard and relaxed filters. Civility does not track readers.</p>
                <a target="_blank" rel="noopener noreferrer">Learn more in Civility <span aria-hidden="true">&#8599;</span></a>
            </div>
            <div class="cp-actions">
                <button type="button" autofocus>Reconsider</button>
                <button type="button"></button>
            </div>`;
        const [back, submit] = dialog.querySelectorAll("button");
        const verbPhrase = verb.toLowerCase() + " anyway";
        dialog.querySelector("#civility-post-reason").textContent =
            `This ${noun} might get automatically filtered by ${levels[level]} clients because Civility detected ${why}.`;
        dialog.querySelector("#civility-post-question").textContent = `Would you like to reconsider or ${verbPhrase}?`;
        dialog.querySelector("a").href = siblingUrl(null, "home", "/@civility");
        submit.textContent = verb + " anyway";

        const expires = Date.now() + 60_000;
        function choose(proceed) {
            if (active?.dialog !== dialog) return;
            dismiss();
            // callAs rechecks the displayed owner in the Supervisor. Only the
            // original plugin request can consume an accepted answer.
            if (owns(owner)) void answer(proceed && Date.now() < expires);
        }
        back.onclick = () => choose(false);
        submit.onclick = () => choose(true);
        dialog.oncancel = event => { event.preventDefault(); choose(false); };
        dialog.onclose = () => choose(false);
        active = { id, dialog, timer: setTimeout(() => choose(false), 60_000) };
        document.body.append(dialog);
        try { dialog.showModal(); } catch { choose(false); }
    }

    // onState includes the initial session. The plugin and account can change
    // in either order. Register once when both identify the same signed-in user.
    let registered;
    function ready() {
        const { user, session, status } = plugin.state();
        if (owns(user) && registered?.user === user && registered.session === session) return;
        dismiss();
        registered = undefined;
        if (!owns(user) || session === 0 || (status && status !== "live")) return;
        registered = { user, session };
        void plugin.call("civility_ready", {}).catch(() => false);
    }
    plugin.on("civility_warning", warn);
    plugin.on("civility_done", ({ id }) => { if (active?.id === id) dismiss(); });
    plugin.onSession(ready);
    account.on("change", ready);
    plugin.onState(ready);
    window.addEventListener("pagehide", dismiss);
    window.addEventListener("pageshow", event => { if (event.persisted) ready(); });
})().catch(() => {
    // Hosts without the Common API cannot offer an interactive override.
});
