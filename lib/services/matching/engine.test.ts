import { describe, expect, it } from "vitest";

import {
  AUTO_MATCH_THRESHOLD,
  RECORDED_PAYMENT_WINDOW_DAYS,
  classifyMatch,
  findPossibleDuplicate,
  findRecordedPayments,
  nameMatches,
  parseReferenceMonth,
  rentAmounts,
  scoreCandidate,
  type LeaseCandidate,
  type RecordedPayment,
  type TransactionInput,
} from "./engine";

const RENT = 950;

const lease: LeaseCandidate = {
  leaseId: "lease-1",
  tenantName: "João Silva",
  monthlyRent: RENT,
  knownIbanHashes: ["hash-joao"],
  propertyTokens: ["Rua Augusta"],
};

function txn(overrides: Partial<TransactionInput> = {}): TransactionInput {
  return {
    id: "txn-1",
    amount: RENT,
    bookingDate: new Date("2026-06-01"),
    counterpartyIbanHash: "hash-joao",
    counterpartyName: "Joao Silva",
    reference: "Renda Junho Rua Augusta",
    ...overrides,
  };
}

describe("scoreCandidate", () => {
  it("full signal stack (IBAN + name + amount + reference) reaches auto-match confidence", () => {
    const score = scoreCandidate(txn(), lease);
    expect(score.reasons).toEqual(
      expect.arrayContaining(["iban_match", "name_match", "amount_exact", "reference_hit"]),
    );
    expect(score.confidence).toBeGreaterThanOrEqual(AUTO_MATCH_THRESHOLD);
  });

  it("name matching tolerates diacritics and order", () => {
    const score = scoreCandidate(
      txn({ counterpartyIbanHash: null, counterpartyName: "SILVA Joao" }),
      lease,
    );
    expect(score.reasons).toContain("name_match");
  });

  it("amount within ±1% counts as exact; a known remainder scores half", () => {
    expect(scoreCandidate(txn({ amount: RENT * 1.005 }), lease).reasons).toContain("amount_exact");
    const partial = scoreCandidate(txn({ amount: 550 }), { ...lease, knownRemainder: 550 });
    expect(partial.reasons).toContain("amount_remainder");
  });

  it("unknown payer: no signals fire → confidence below suggestion threshold", () => {
    const score = scoreCandidate(
      txn({
        counterpartyIbanHash: "hash-stranger",
        counterpartyName: "Unrelated Corp Lda",
        amount: 123.45,
        reference: "invoice 998877",
      }),
      lease,
    );
    expect(score.reasons).toEqual([]);
    expect(score.confidence).toBe(0);
  });
});

describe("an account the owner confirmed", () => {
  /** Nothing but the account and the amount: not the name, not a rent word, no earlier match. */
  const bare = (overrides: Partial<TransactionInput> = {}) =>
    txn({
      counterpartyIbanHash: "hash-ana",
      counterpartyName: "Unrelated Corp Lda",
      reference: "transfer 998877",
      ...overrides,
    });
  const confirmed: LeaseCandidate = {
    leaseId: "lease-1",
    tenantName: "João Silva",
    monthlyRent: RENT,
    learnedIbanHashes: ["hash-ana"],
  };

  it("paying exactly the rent reaches the auto-match threshold on that alone", () => {
    const score = scoreCandidate(bare(), confirmed);

    expect(score.reasons).toEqual(["learned_account", "amount_exact"]);
    expect(score.confidence).toBe(AUTO_MATCH_THRESHOLD);
    expect(classifyMatch(bare(), [confirmed]).status).toBe("auto_matched");
  });

  it("paying anything else is only a known account, which waits for the owner", () => {
    for (const amount of [500, RENT * 2, RENT * 3, 1200]) {
      const score = scoreCandidate(bare({ amount }), confirmed);

      expect(score.reasons).not.toContain("learned_account");
      expect(score.reasons).toContain("iban_match");
      expect(classifyMatch(bare({ amount }), [confirmed]).status).toBe("needs_review");
    }
  });

  it("scores any other amount exactly as a known account does today: nothing is added", () => {
    const known: LeaseCandidate = {
      ...confirmed,
      learnedIbanHashes: [],
      knownIbanHashes: ["hash-ana"],
    };
    const evidence = [
      bare({ amount: 500 }),
      bare({ amount: RENT * 2, counterpartyName: "Joao Silva", reference: "renda duas" }),
      bare({ amount: RENT * 3, counterpartyName: "Joao Silva" }),
      bare({ amount: 1200, reference: "renda" }),
    ];

    for (const movement of evidence) {
      expect(scoreCandidate(movement, confirmed)).toEqual(scoreCandidate(movement, known));
    }
  });

  it("counts once: a confirmed account that is also a known one is not scored twice", () => {
    const both = { ...confirmed, knownIbanHashes: ["hash-ana"] };
    const score = scoreCandidate(bare(), both);

    expect(score.reasons).toEqual(["learned_account", "amount_exact"]);
    expect(score.confidence).toBe(AUTO_MATCH_THRESHOLD);
  });

  it("never scores above one, whatever else agrees", () => {
    const score = scoreCandidate(
      bare({ counterpartyName: "Joao Silva", reference: "Renda Junho Rua Augusta" }),
      { ...confirmed, propertyTokens: ["Rua Augusta"] },
    );

    expect(score.reasons).toEqual(
      expect.arrayContaining(["learned_account", "name_match", "amount_exact", "reference_hit"]),
    );
    expect(score.confidence).toBe(1);
  });

  it("is only the accounts the owner confirmed: another hash gets nothing from it", () => {
    const score = scoreCandidate(bare({ counterpartyIbanHash: "hash-someone-else" }), confirmed);

    expect(score.reasons).toEqual(["amount_exact"]);
    expect(score.confidence).toBeLessThan(AUTO_MATCH_THRESHOLD);
  });

  it("is still a known account for a candidate that has no other record of it", () => {
    const score = scoreCandidate(bare({ amount: 500 }), { ...confirmed, knownIbanHashes: [] });

    expect(score.reasons).toEqual(["iban_match"]);
  });

  describe("shared by two contracts", () => {
    const flat = { ...confirmed, leaseId: "flat", monthlyRent: 910 };
    const garage = { ...confirmed, leaseId: "garage", monthlyRent: 95 };

    it("the rent tells them apart, and the flat's rent allocates to the flat", () => {
      const result = classifyMatch(bare({ amount: 910 }), [garage, flat]);

      expect(result.best?.leaseId).toBe("flat");
      expect(result.ambiguous).toBe(false);
      expect(result.status).toBe("auto_matched");
    });

    it("an amount that is neither rent waits", () => {
      expect(classifyMatch(bare({ amount: 500 }), [garage, flat]).status).toBe("needs_review");
    });

    it("two contracts at one rent are too close to call, and wait", () => {
      const twin = { ...flat, leaseId: "twin" };
      const result = classifyMatch(bare({ amount: 910 }), [flat, twin]);

      expect(result.ambiguous).toBe(true);
      expect(result.status).toBe("needs_review");
    });
  });
});

describe("classifyMatch", () => {
  const leaseB: LeaseCandidate = {
    leaseId: "lease-2",
    tenantName: "João Silva",
    monthlyRent: 1200,
    knownIbanHashes: ["hash-joao"],
    propertyTokens: ["Villa Cascais"],
  };

  it("multi-property tenant: amount disambiguates the lease", () => {
    const result = classifyMatch(txn({ amount: 1200, reference: "renda" }), [lease, leaseB]);
    expect(result.best?.leaseId).toBe("lease-2");
    expect(result.status).toBe("auto_matched");
  });

  it("equal-rent ambiguity guard: top-two too close → needs_review, never auto", () => {
    const equalRent = { ...leaseB, monthlyRent: RENT, propertyTokens: ["Rua Augusta"] };
    const result = classifyMatch(txn(), [lease, equalRent]);
    expect(result.ambiguous).toBe(true);
    expect(result.status).toBe("needs_review");
  });

  it("weak evidence stays in review even as best candidate", () => {
    const result = classifyMatch(
      txn({ counterpartyIbanHash: null, counterpartyName: null, reference: null }),
      [lease],
    );
    expect(result.best?.leaseId).toBe("lease-1");
    expect(result.status).toBe("needs_review");
  });
});

describe("findPossibleDuplicate", () => {
  const prior = txn({ id: "txn-0", bookingDate: new Date("2026-05-31") });

  it("same counterparty + amount within 3 days → flags the prior transaction", () => {
    expect(findPossibleDuplicate(txn(), [prior])).toBe("txn-0");
  });

  it("outside the window or different amount → no flag", () => {
    expect(findPossibleDuplicate(txn({ bookingDate: new Date("2026-06-10") }), [prior])).toBeNull();
    expect(findPossibleDuplicate(txn({ amount: RENT + 50 }), [prior])).toBeNull();
  });

  it("matches on normalized name when IBAN is missing", () => {
    const noIban = txn({ counterpartyIbanHash: null, counterpartyName: "JOÃO  SILVA" });
    const priorNoIban = txn({
      id: "txn-0",
      counterpartyIbanHash: null,
      counterpartyName: "joao silva",
      bookingDate: new Date("2026-05-31"),
    });
    expect(findPossibleDuplicate(noIban, [priorNoIban])).toBe("txn-0");
  });
});

describe("findRecordedPayments", () => {
  const booked = { amount: RENT, bookingDate: new Date("2026-06-10") };
  const recorded = (id: string, date: string, amount = RENT): RecordedPayment => ({
    id,
    amount,
    date: new Date(date),
  });

  it("finds a payment for the same amount recorded around the booking date", () => {
    expect(findRecordedPayments(booked, [recorded("r-1", "2026-06-02")])).toEqual([
      recorded("r-1", "2026-06-02"),
    ]);
  });

  it("is the same money only to the cent", () => {
    expect(findRecordedPayments(booked, [recorded("r-1", "2026-06-10", RENT + 0.01)])).toEqual([]);
    expect(findRecordedPayments(booked, [recorded("r-1", "2026-06-10", RENT - 0.01)])).toEqual([]);
    // Float noise from a sum of cents is not a difference.
    expect(findRecordedPayments(booked, [recorded("r-1", "2026-06-10", RENT + 1e-9)])).toHaveLength(
      1,
    );
  });

  it(`looks ${RECORDED_PAYMENT_WINDOW_DAYS} days either side of the booking, and no further`, () => {
    expect(RECORDED_PAYMENT_WINDOW_DAYS).toBe(10);
    const ids = (dates: string[]) =>
      findRecordedPayments(
        booked,
        dates.map((date) => recorded(`r-${date}`, date)),
      ).map((payment) => payment.id);

    expect(ids(["2026-05-31", "2026-06-20"])).toEqual(["r-2026-05-31", "r-2026-06-20"]);
    expect(ids(["2026-05-30"])).toEqual([]);
    expect(ids(["2026-06-21"])).toEqual([]);
  });

  it("gives every payment that fits, nearest first, and picks none", () => {
    const found = findRecordedPayments(booked, [
      recorded("r-far", "2026-06-01"),
      recorded("r-near", "2026-06-09"),
      recorded("r-b", "2026-06-12"),
      recorded("r-a", "2026-06-08"),
      recorded("r-wrong-amount", "2026-06-10", RENT * 2),
    ]);

    // r-a and r-b are both two days off: the tie goes to the id, so the order is stable.
    expect(found.map((payment) => payment.id)).toEqual(["r-near", "r-a", "r-b", "r-far"]);
  });

  it("finds nothing among nothing, and takes a window of its own", () => {
    expect(findRecordedPayments(booked, [])).toEqual([]);
    expect(findRecordedPayments(booked, [recorded("r-1", "2026-06-02")], 7)).toHaveLength(0);
    expect(findRecordedPayments(booked, [recorded("r-1", "2026-06-02")], 8)).toHaveLength(1);
  });
});

describe("parseReferenceMonth", () => {
  it("parses MM/YYYY and YYYY-MM forms", () => {
    expect(parseReferenceMonth("renda 07/2026")).toEqual({ year: 2026, month: 7 });
    expect(parseReferenceMonth("2026-07 rua augusta")).toEqual({ year: 2026, month: 7 });
  });

  it("returns null when no month token exists (wrong-reference guard input)", () => {
    expect(parseReferenceMonth("transferencia familiar")).toBeNull();
  });
});

describe("nameMatches", () => {
  it("finds a tenant whose long name the bank cut short", () => {
    expect(nameMatches("Sofia Paula Valadas Ferrei", "Sofia Paula Valadas Ferreira")).toBe(true);
    expect(nameMatches("JOANA FILIPA DA COST", "Joana Costa")).toBe(true);
    expect(nameMatches("SINGH E SHARMA LDA", "Singh e Sharma, Lda.")).toBe(true);
  });

  it("finds a payer who uses fewer of their names", () => {
    expect(nameMatches("SOFIA FERREIRA", "Sofia Paula Valadas Ferreira")).toBe(true);
  });

  it("does not take one shared surname, or a particle, for the same person", () => {
    expect(nameMatches("Maria da Silva", "Ana da Silva")).toBe(false);
    expect(nameMatches("RUBEN ALEXANDRE DO", "Joana do Carmo")).toBe(false);
    expect(nameMatches("ALFA LDA", "Beta Lda")).toBe(false);
  });

  it("only cuts the last word, and not to one or two letters", () => {
    expect(nameMatches("SOF PAULA", "Sofia Paula")).toBe(false);
    expect(nameMatches("ANA C", "Ana Costa")).toBe(false);
  });
});

describe("suggestions without a payer's account (Millennium BCP)", () => {
  const sofia: LeaseCandidate = {
    leaseId: "sofia",
    tenantName: "Sofia Paula Valadas Ferreira",
    monthlyRent: 653,
  };
  const ruben: LeaseCandidate = {
    leaseId: "ruben",
    tenantName: "Ruben Alexandre Dores",
    monthlyRent: 466,
  };
  const joana: LeaseCandidate = {
    leaseId: "joana",
    tenantName: "Joana Filipa da Costa",
    monthlyRent: 466,
  };
  const bcp = (amount: number, name: string): TransactionInput => ({
    id: "bcp",
    amount,
    bookingDate: new Date("2026-12-07"),
    counterpartyIbanHash: null,
    counterpartyName: name,
    reference: null,
  });

  it("the payer's name and the rent suggest that tenant, and never allocate", () => {
    const result = classifyMatch(bcp(466, "RUBEN ALEXANDRE DO"), [sofia, ruben, joana]);

    expect(result.suggested?.leaseId).toBe("ruben");
    expect(result.suggested?.reasons).toEqual(["name_match", "amount_exact"]);
    expect(result.ambiguous).toBe(false);
    expect(result.status).toBe("needs_review");
  });

  it("the payer's name alone suggests that tenant, for a part of the rent", () => {
    const result = classifyMatch(bcp(582.7, "Sofia Paula Valadas Ferrei"), [sofia, ruben, joana]);

    expect(result.suggested?.leaseId).toBe("sofia");
    expect(result.ambiguous).toBe(false);
  });

  it("two contracts that nothing points at are not 'more than one possible'", () => {
    const result = classifyMatch(bcp(646.21, "Someone Else"), [sofia, ruben, joana]);

    expect(result.suggested).toBeNull();
    expect(result.ambiguous).toBe(false);
  });

  it("an amount two tenants pay, from a payer neither is, suggests nobody", () => {
    const result = classifyMatch(bcp(466, "Someone Else"), [ruben, joana]);

    expect(result.suggested).toBeNull();
    expect(result.ambiguous).toBe(false);
  });

  it("one name on two contracts is too close to call, and suggests nobody by name", () => {
    const second = { ...sofia, leaseId: "sofia-garage", monthlyRent: 80 };
    const result = classifyMatch(bcp(300, "Sofia Paula Valadas Ferrei"), [sofia, second]);

    expect(result.ambiguous).toBe(true);
    expect(result.suggested).toBeNull();
  });
});

describe("a payer's name the owner confirmed (learned_name)", () => {
  const ruben: LeaseCandidate = {
    leaseId: "ruben",
    tenantName: "Ruben Alexandre Dores",
    monthlyRent: 466,
    learnedNameKeys: ["key-ruben"],
  };
  const named = (amount: number, overrides: Partial<TransactionInput> = {}): TransactionInput => ({
    id: "bcp",
    amount,
    bookingDate: new Date("2026-12-03"),
    counterpartyIbanHash: null,
    counterpartyName: "RUBEN ALEXANDRE DO",
    payerNameKey: "key-ruben",
    reference: null,
    ...overrides,
  });

  it("with the rent is enough to allocate", () => {
    const result = classifyMatch(named(466), [ruben]);
    expect(result.best?.reasons).toEqual(["learned_name", "amount_exact"]);
    expect(result.status).toBe("auto_matched");
  });

  it("with what is left of a part-paid month is enough to allocate", () => {
    const result = classifyMatch(named(70.3), [{ ...ruben, knownRemainder: 70.3 }]);
    expect(result.best?.reasons).toEqual(["learned_name", "amount_remainder"]);
    expect(result.status).toBe("auto_matched");
  });

  it("with any other amount only suggests", () => {
    const result = classifyMatch(named(300), [ruben]);
    expect(result.best?.reasons).toEqual(["name_match"]);
    expect(result.suggested?.leaseId).toBe("ruben");
    expect(result.status).toBe("needs_review");
  });

  it("counts only where the bank sent no account", () => {
    const score = scoreCandidate(named(466, { counterpartyIbanHash: "hash-other" }), ruben);
    expect(score.reasons).not.toContain("learned_name");
    expect(score.confidence).toBeLessThan(AUTO_MATCH_THRESHOLD);
  });

  it("is not another payer's name", () => {
    const result = classifyMatch(named(466, { payerNameKey: "key-someone" }), [ruben]);
    expect(result.status).toBe("needs_review");
  });
});

describe("the amount the month owes (step 6)", () => {
  const ana: LeaseCandidate = {
    leaseId: "ana",
    tenantName: "Ana Costa",
    monthlyRent: 800,
    learnedNameKeys: ["key-ana"],
  };
  const from = (amount: number): TransactionInput => ({
    id: "bcp",
    amount,
    bookingDate: new Date("2027-01-04"),
    counterpartyIbanHash: null,
    counterpartyName: "ANA COSTA",
    payerNameKey: "key-ana",
    reference: null,
  });

  it("takes a pending yearly update's rent as the rent", () => {
    const result = classifyMatch(from(818.4), [{ ...ana, owedAmounts: [818.4] }]);
    expect(result.best?.reasons).toEqual(["learned_name", "amount_exact"]);
    expect(result.status).toBe("auto_matched");
  });

  it("does not take the new rent before the update is on the months", () => {
    const result = classifyMatch(from(818.4), [ana]);
    expect(result.best?.reasons).toEqual(["name_match"]);
    expect(result.status).toBe("needs_review");
  });

  it("takes 75% of the rent from an entity, which withholds 25% IRS", () => {
    const result = classifyMatch(from(600), [{ ...ana, withholds: true }]);
    expect(result.best?.reasons).toEqual(["learned_name", "amount_exact"]);
    expect(result.status).toBe("auto_matched");
  });

  it("and 75% of a pending update's rent", () => {
    expect(
      scoreCandidate(from(613.8), { ...ana, withholds: true, owedAmounts: [818.4] }).reasons,
    ).toContain("amount_exact");
  });

  it("does not take 75% from a person, who withholds nothing", () => {
    expect(scoreCandidate(from(600), ana).reasons).not.toContain("amount_exact");
  });
});

describe("rentAmounts", () => {
  it("lists the rent, the owed amounts and, for an entity, three quarters of each, once each", () => {
    expect(
      rentAmounts({
        leaseId: "x",
        tenantName: "X Lda",
        monthlyRent: 1000,
        owedAmounts: [1000, 1020],
        withholds: true,
      }),
    ).toEqual([1000, 1020, 750, 765]);
  });
});
