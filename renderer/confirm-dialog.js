/* Shared accessible confirmation dialog. Cancellation is always safe/default. */
(function () {
  let queue = Promise.resolve();

  function show(options = {}) {
    const dialog = document.getElementById("confirm-dialog");
    if (!dialog || typeof dialog.showModal !== "function") return Promise.resolve(false);

    return new Promise((resolve) => {
      const title = dialog.querySelector("#confirm-title");
      const message = dialog.querySelector("#confirm-message");
      const previewWrap = dialog.querySelector("#confirm-preview-wrap");
      const preview = dialog.querySelector("#confirm-preview");
      const previewLabel = dialog.querySelector("#confirm-preview-label");
      const cancel = dialog.querySelector("#confirm-cancel");
      const accept = dialog.querySelector("#confirm-accept");
      const previouslyFocused = document.activeElement;
      let settled = false;

      title.textContent = options.title || "Confirm action";
      message.textContent = options.message || "Are you sure you want to continue?";
      accept.textContent = options.confirmLabel || "Confirm";
      cancel.textContent = options.cancelLabel || "Cancel";
      dialog.dataset.danger = String(options.danger !== false);

      const previewText = options.preview || "";
      preview.textContent = previewText;
      previewWrap.hidden = !previewText;
      previewLabel.textContent = options.previewLabel || "Preview";

      const cleanup = () => {
        dialog.removeEventListener("close", onClose);
        dialog.removeEventListener("click", onBackdropClick);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
        if (previouslyFocused instanceof HTMLElement && document.contains(previouslyFocused)) {
          previouslyFocused.focus();
        }
      };
      const onClose = () => finish(dialog.returnValue === "confirm");
      const onBackdropClick = (event) => {
        if (event.target === dialog) dialog.close("cancel");
      };

      dialog.returnValue = "cancel";
      dialog.addEventListener("close", onClose);
      dialog.addEventListener("click", onBackdropClick);
      try {
        dialog.showModal();
        cancel.focus();
      } catch {
        cleanup();
        resolve(false);
      }
    });
  }

  window.confirmDialog = function confirmDialog(options = {}) {
    const run = () => show(options);
    const result = queue.then(run, run);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };
})();
