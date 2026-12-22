// A bank account number with all but its last four digits hidden: "•••• 1234".
export const maskAccount = (n = "") => (n && n.length > 4 ? `•••• ${n.slice(-4)}` : n || "--");

// The saved bank account, or null: with none saved the API answers with a string instead of an object.
export const bankAccount = (v) => (v && typeof v === "object" && v.accountNumber ? v : null);
