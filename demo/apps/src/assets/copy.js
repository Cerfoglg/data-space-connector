// Copies the text next to a "Copy" button. Without scripts the text can still be selected by hand.
for (const button of document.querySelectorAll("button[data-copy]")) {
  button.hidden = false;
  const label = button.textContent;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(document.getElementById(button.dataset.copy));
      button.textContent = "Selected. Press Ctrl+C or ⌘C";
    }
    setTimeout(() => (button.textContent = label), 2500);
  });
}
