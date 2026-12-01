/** A draft has no claim number yet (it gets one when submitted); its temporary id is not shown. */
export const shownRequestId = (id: string) => (id.startsWith("DRAFT-") ? "Draft · no number yet" : id);
