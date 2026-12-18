const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
const scanner = source.slice(source.indexOf("function parseTicketDate"), source.indexOf("function potentialDuplicates"));
const context = vm.createContext({
  console,
  localDateString: (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
  $: () => ({ textContent: "" })
});
vm.runInContext(`${scanner}; globalThis.parse = extractTicketFields; globalThis.scan = recognizeTicket;`, context);

test("extracts a labeled pre-tax subtotal instead of the total", () => {
  for (const text of [
    "Subtotal $27.10\nSales Tax $1.90\nTotal $29.00",
    "Amount Due $29.00\nSubt0tal: 27.10\nSales Tax 1.90\nTotal 29.00",
    "Subtotal\n27.10\nTax\n1.90\nTotal\n29.00"
  ]) {
    assert.equal(context.parse(text).price, "27.10");
  }
});

test("does not guess a pre-tax price from total, tax, or unlabeled numbers", () => {
  for (const text of [
    "Subtotal ar, 3\nSales Tax £20\nTotal 2000 Jo",
    "Request an Estimate\notal E10 |\n5 Tax 80 |\n29.00\nJLC:20261122",
    "27.10\n1.90\n29.00",
    "Total $29.00",
    "Subtotal\nTotal\n29.00",
    "Subtotal ar, 3\n$29.00"
  ]) {
    assert.equal(context.parse(text).price, "");
  }
});

test("region OCR cannot replace a recognized subtotal with an after-tax total", async () => {
  const passes = [
    "Customer: Example\nSubtotal 27.10\nSales Tax 1.90\nTotal 29.00",
    "Request an Estimate\notal E10 |\n5 Tax 80 |\n29.00\nJLC:20261122"
  ];
  context.getTesseractWorker = async () => ({
    recognize: async () => ({ data: { text: passes.shift(), confidence: 90 } })
  });
  context.prepareTicketImage = async () => ({
    image: "prepared",
    regions: [{ name: "Subtotal area", image: "crop" }]
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10");
  assert.match(result.text, /\[Subtotal area\]/);
});

test("unreadable subtotal leaves the price blank and asks for manual entry", async () => {
  const passes = [
    "Customer: Example\nSubtotal ar, 3\nSales Tax £20\nTotal 2000 Jo",
    "otal E10 |\n5 Tax 80 |\n29.00\nJLC:20261122"
  ];
  context.getTesseractWorker = async () => ({
    recognize: async () => ({ data: { text: passes.shift(), confidence: 90 } })
  });
  context.prepareTicketImage = async () => ({
    image: "prepared",
    regions: [{ name: "Subtotal area", image: "crop" }]
  });
  const result = await context.scan("original");
  assert.equal(result.price, "");
  assert.match(result.message, /pre-tax price.*manually/i);
});

test("rereads the located subtotal row without using the total", async () => {
  const passes = [
    { text: "Subtotal ar, 3\nSales Tax £20\nTotal 2000 Jo", confidence: 90, blocks: [
      { paragraphs: [{ lines: [{ text: "Subtotal ar, 3", bbox: { x0: 400, y0: 600, x1: 500, y1: 620 } }] }] }
    ] },
    { text: "otal E10 |\n5 Tax 80 |\n29.00", confidence: 90 },
    { text: "Subtotal $27.10", confidence: 90 }
  ];
  const modes = [];
  let croppedFrom;
  context.window = { createImageBitmap: true };
  context.createImageBitmap = async (image) => {
    croppedFrom = image;
    return { width: 1000, height: 1000, close() {} };
  };
  context.document = {
    createElement: () => ({
      getContext: () => ({ drawImage() {} }),
      toBlob: (callback) => callback("row crop")
    })
  };
  context.getTesseractWorker = async () => ({
    recognize: async () => ({ data: passes.shift() }),
    setParameters: async (parameters) => modes.push(parameters.tessedit_pageseg_mode)
  });
  context.prepareTicketImage = async () => ({
    image: "prepared",
    regions: [{ name: "Subtotal area", image: "crop" }]
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10");
  assert.equal(croppedFrom, "prepared");
  assert.deepEqual(modes, ["7", "3"]);
  assert.match(result.text, /\[Subtotal row\]/);
});

test("keeps the price blank and restores OCR mode if the subtotal row fails", async () => {
  const passes = [
    { text: "Subtotal ar, 3\nTotal 29.00", confidence: 90, blocks: [
      { paragraphs: [{ lines: [{ text: "Subtotal ar, 3", bbox: { x0: 400, y0: 600, x1: 500, y1: 620 } }] }] }
    ] },
    { text: "29.00", confidence: 90 }
  ];
  const modes = [];
  context.getTesseractWorker = async () => ({
    recognize: async () => {
      if (!passes.length) throw new Error("Row OCR failed");
      return { data: passes.shift() };
    },
    setParameters: async (parameters) => modes.push(parameters.tessedit_pageseg_mode)
  });
  const result = await context.scan("original");
  assert.equal(result.price, "");
  assert.match(result.message, /could not reread the subtotal row/i);
  assert.deepEqual(modes, ["7", "3"]);
});
