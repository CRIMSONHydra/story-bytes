/** Whether a key press belongs to a form field, so page shortcuts must leave it alone. */
export const isFormTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement
  || target instanceof HTMLTextAreaElement
  || target instanceof HTMLSelectElement;
