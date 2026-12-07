import { describe, expect, it } from "vitest";

import { payerFromReference, payerName } from "./payer-name";

describe("payerFromReference", () => {
  // The texts Millennium BCP sent for incoming transfers (Finanças › Movimentos, 2026-12-07).
  it.each([
    ["TRF. P O SINGH E SHARMA LDA", "SINGH E SHARMA LDA"],
    ["TRF DE MOHAMMAD MAHABUB", "MOHAMMAD MAHABUB"],
    ["TRF. P O Sofia Paula Valadas Ferrei", "Sofia Paula Valadas Ferrei"],
    ["TRF. P O RUBEN ALEXANDRE DO", "RUBEN ALEXANDRE DO"],
    ["TRF. P O JOANA FILIPA DA COST", "JOANA FILIPA DA COST"],
  ])("reads the payer out of %j", (reference, payer) => {
    expect(payerFromReference(reference)).toBe(payer);
  });

  it.each([
    ["TRF P/O Ana Costa", "Ana Costa"],
    ["TRF.P/O ANA COSTA", "ANA COSTA"],
    ["TRF SEPA DE Ana Costa", "Ana Costa"],
    ["TRF MB WAY DE ANA COSTA", "ANA COSTA"],
    ["TRANSFERENCIA DE Ana Costa", "Ana Costa"],
    ["TRF DE ANA COSTA…", "ANA COSTA"],
    ["TRF DE ANA COSTA...", "ANA COSTA"],
  ])("reads other ways of writing a transfer: %j", (reference, payer) => {
    expect(payerFromReference(reference)).toBe(payer);
  });

  it.each([
    "PAGAMENTO CARTAO DE CREDITO",
    "Renda dezembro",
    "DE ANA COSTA",
    "TRF 123456",
    "TRF DE",
    "TRF P O 12",
    "",
  ])("names nobody in %j", (reference) => {
    expect(payerFromReference(reference)).toBeNull();
  });

  it("names nobody without a text", () => {
    expect(payerFromReference(null)).toBeNull();
    expect(payerFromReference(undefined)).toBeNull();
  });
});

describe("payerName", () => {
  it("keeps the name the bank sent", () => {
    expect(payerName("Ana Costa", "TRF DE JOAO SILVA")).toBe("Ana Costa");
  });

  it("reads the text when the bank sent no name, or a blank one", () => {
    expect(payerName(null, "TRF DE JOAO SILVA")).toBe("JOAO SILVA");
    expect(payerName("  ", "TRF DE JOAO SILVA")).toBe("JOAO SILVA");
  });
});
