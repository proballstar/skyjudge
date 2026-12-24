/** What --init writes: made-up examples to replace, in the three shapes people ask about. */
const EXAMPLES = [
  {
    id: "invoice-1",
    prompt: 'Extract JSON {"total", "due"} from this invoice. total is the amount due as a number, due is YYYY-MM-DD.\n\nINVOICE 4471\nSubtotal 1,180.00\nDiscount 5% -59.00\nTax 8% 89.68\nInvoice date 12 March 2026\nTerms: net 30',
    expected: { total: 1210.68, due: "2026-04-11" },
  },
  {
    id: "ticket-1",
    prompt: 'Return JSON {"order", "refund"} for this message. refund is true only if the customer asks for money back.\n\nHi, order B-2093 turned up damaged. I don\'t need a refund, just send another one please.',
    expected: { order: "B-2093", refund: false },
  },
  {
    id: "tool-call-1",
    prompt: 'Today is Tuesday 3 March 2026. Return the arguments for book_room as JSON {"date", "start", "minutes"}, with date as YYYY-MM-DD and start as 24 hour HH:MM.\n\nUser: book me a room this Friday from half past two until quarter past three',
    expected: { date: "2026-03-06", start: "14:30", minutes: 45 },
  },
];

export const STARTER = `${EXAMPLES.map((e) => JSON.stringify(e)).join("\n")}\n`;
