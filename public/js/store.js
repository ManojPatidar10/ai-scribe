// The consultation being set up, held in memory between the setup and consent screens.
// Nothing about a patient is written to the browser's storage.
export const draft = {
  current: null,
  set(value) {
    this.current = value;
  },
  clear() {
    this.current = null;
  },
};
