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
vm.runInContext(`${scanner}; globalThis.parse = extractTicketFields; globalThis.scan = recognizeTicket; globalThis.priceFromAmountColumn = priceFromAmountColumn; globalThis.priceFromConsistentTotals = priceFromConsistentTotals;`, context);
const photoSource = source.slice(source.indexOf("function scorePhotoQuality"), source.indexOf("async function ensurePhotoMeta"));
vm.runInContext(`${photoSource}; globalThis.scorePhotoQuality = scorePhotoQuality; globalThis.hashDistance = hashDistance; globalThis.bitsToHex = bitsToHex;`, context);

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

test("extracts the customer, clean name, address, and labeled subtotal across the five samples", () => {
  const samples = [
    ["Simplepath Retirement - Alt 19", "220 Alt 19", "Simplepath Retirement", "220 Alt 19", "273.83"],
    ["Armando Galella - Dunedin", "1379 Curlew Road", "Armando Galella", "1379 Curlew Road", "290.00"],
    ["Optical Outlets - Clearwater", "2436 State Road 580", "Optical Outlets", "2436 State Road 580", "45.00"],
    ["Mamarome LLC - Clearwater", "616 E Street", "Mamarome LLC", "616 E Street", "200.00"],
    ["Country Woods Hair Design - Palm Harbor", "831 CR-1", "Country Woods Hair Design", "831 CR-1", "27.10"]
  ];
  for (const [nameLine, addressLine, expectedName, expectedAddress, expectedPrice] of samples) {
    const parsed = context.parse(`${nameLine}\n${addressLine}\nPalm Harbor\nSubtotal ${expectedPrice}\nSales Tax 1.90\nTotal 29.00`);
    assert.equal(parsed.customer, expectedName);
    assert.match(parsed.address, new RegExp(expectedAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(parsed.price, expectedPrice);
  }
});

test("uses the top amount column entry only with all three invoice labels", () => {
  const examples = [
    ["$273.83\n$19.17\n$293.00", "273.83"],
    ["$290.00\n$0.00\n$290.00", "290.00"],
    ["$45.00\n$3.15\n$48.15", "45.00"],
    ["$200.00\n$14.00\n$214.00", "200.00"],
    ["$27.10\n$1.90\n$29.00", "27.10"]
  ];
  for (const [amounts, expectedSubtotal] of examples) {
    assert.equal(context.priceFromAmountColumn(amounts, "Subtotal\nSales Tax\nTotal"), expectedSubtotal);
  }
  assert.equal(context.priceFromAmountColumn("$27.10\n$1.90", "Subtotal\nSales Tax\nTotal"), "");
  assert.equal(context.priceFromAmountColumn("$27.10\n$1.90\n$29.00", "Subtotal\nTotal"), "");
});

test("region OCR cannot replace a recognized subtotal with an after-tax total", async () => {
  const passes = [
    "Customer: Example\nSubtotal 27.10\nSales Tax 1.90\nTotal 29.00",
    "Request an Estimate\notal E10 |\n5 Tax 80 |\n29.00\nJLC:20261122"
  ];
  context.getTesseractWorker = async () => ({
    recognize: async () => ({ data: { text: passes.shift() || "", confidence: 90 } })
  });
  context.prepareTicketImage = async () => ({
    image: "prepared",
    regions: [{ name: "Subtotal area", image: "crop" }]
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10", JSON.stringify(result));
  assert.doesNotMatch(result.text, /\[Subtotal area\]/);
});

test("unreadable subtotal leaves the price blank and asks for manual entry", async () => {
  const passes = [
    "Customer: Example\nSubtotal ar, 3\nSales Tax £20\nTotal 2000 Jo",
    "otal E10 |\n5 Tax 80 |\n29.00\nJLC:20261122"
  ];
  context.getTesseractWorker = async () => ({
    recognize: async () => ({ data: { text: passes.shift() || "", confidence: 90 } })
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
    recognize: async (image, options = {}) => {
      if (options.tessedit_pageseg_mode) modes.push(options.tessedit_pageseg_mode);
      return { data: passes.shift() };
    }
  });
  context.prepareTicketImage = async () => ({
    image: "prepared",
    regions: [{ name: "Subtotal area", image: "crop" }]
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10");
  assert.equal(croppedFrom, "prepared");
  assert.deepEqual(modes, ["7"]);
  assert.match(result.text, /\[Subtotal row\]/);
});

test("keeps the price blank and retries alternative scans if the subtotal row fails", async () => {
  const passes = [
    { text: "Subtotal ar, 3\nTotal 29.00", confidence: 90, blocks: [
      { paragraphs: [{ lines: [{ text: "Subtotal ar, 3", bbox: { x0: 400, y0: 600, x1: 500, y1: 620 } }] }] }
    ] },
    { text: "29.00", confidence: 90 }
  ];
  const modes = [];
  context.getTesseractWorker = async () => ({
    recognize: async (image, options = {}) => {
      if (options.tessedit_pageseg_mode) modes.push(options.tessedit_pageseg_mode);
      if (options.tessedit_pageseg_mode === "7") throw new Error("Row OCR failed");
      return { data: passes.shift() || { text: "", confidence: 90 } };
    }
  });
  const originalError = context.console.error;
  context.console.error = () => {};
  let result;
  try {
    result = await context.scan("original");
  } finally {
    context.console.error = originalError;
  }
  assert.equal(result.price, "");
  assert.match(result.message, /could not reread the subtotal row/i);
  assert.deepEqual(modes, ["7", "11", "6", "11"]);
});

test("tries sparse original OCR when ordinary scans cannot read the subtotal", async () => {
  const passes = [
    { text: "Subtotal ar, 3\nSales Tax £20\nTotal 2000 Jo", confidence: 90 },
    { text: "otal E10 |\n5 Tax 80 |\n29.00", confidence: 90 },
    { text: "Subtotal $27.10\nSales Tax $1.90\nTotal $29.00", confidence: 90 }
  ];
  const calls = [];
  context.getTesseractWorker = async () => ({
    recognize: async (image, options = {}) => {
      calls.push({ image, mode: options.tessedit_pageseg_mode });
      return { data: passes.shift() };
    }
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10");
  assert.deepEqual(calls.map((call) => call.mode), [undefined, undefined, "11"]);
  assert.equal(calls[2].image, "original");
  assert.match(result.text, /\[Original photo, sparse text\]/);
});

test("tries sparse region OCR after original-photo passes do not read a subtotal", async () => {
  const passes = [
    { text: "Subtotal ar, 3\nSales Tax £20\nTotal 2000 Jo", confidence: 90 },
    { text: "29.00", confidence: 90 },
    { text: "29.00", confidence: 90 },
    { text: "Total 29.00", confidence: 90 },
    { text: "Subtotal 27.10\nTax 1.90\nTotal 29.00", confidence: 90 }
  ];
  context.getTesseractWorker = async () => ({
    recognize: async () => ({ data: passes.shift() })
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10");
  assert.match(result.text, /\[Subtotal area, sparse text\]/);
});

test("uses a high-resolution amount column when labels are recognized elsewhere", async () => {
  const passes = [
    { text: "Country Woods Hair Design - Palm Harbor\n831 CRA\nSubtotal ar, 3\nSales Tax £20\nTotal 2000 Jo", confidence: 90 },
    { text: "otal E10 |\n5 Tax 80 |\n29.00", confidence: 90 },
    { text: "Subtotal ar, 3\nSales Tax £20\nTotal 2000 Jo", confidence: 90 },
    { text: "$27.10\n$1.90\n$29.00", confidence: 90 }
  ];
  const options = [];
  context.getTesseractWorker = async () => ({
    recognize: async (image, recognizeOptions = {}) => {
      options.push(recognizeOptions);
      return { data: passes.shift() };
    }
  });
  context.prepareTicketImage = async () => ({
    image: "prepared",
    regions: [
      { name: "Subtotal area", image: "table" },
      { name: "Subtotal area, high contrast", image: "table-threshold" },
      { name: "Subtotal amount column", image: "amounts" }
    ]
  });
  const result = await context.scan("original");
  assert.equal(result.price, "27.10", JSON.stringify(result));
  assert.equal(options.at(-1).tessedit_pageseg_mode, "4");
  assert.match(result.text, /\[Subtotal amount column\]/);
});

test("strips a trailing city from the customer name when it matches the address", () => {
  const fields = context.parse("Country Woods Hair Design Palm Harbor\n831 CR-1\nPalm Harbor FL 34683\nSubtotal $27.10");
  assert.equal(fields.customer, "Country Woods Hair Design");
  assert.equal(fields.address, "831 CR-1, Palm Harbor FL 34683");
});

test("uses amounts that add up as a cross-check for the subtotal", () => {
  const labels = "Subtotal\nSales Tax\nTotal\n";
  assert.equal(context.priceFromAmountColumn("5.00\n27.10\n1.90\n29.00", labels), "27.10");
  assert.equal(context.priceFromConsistentTotals(`${labels}27.10 1.90 29.00`), "27.10");
  assert.equal(context.priceFromConsistentTotals(`${labels}27.10 3.90 29.00`), "");
  assert.equal(context.priceFromConsistentTotals("27.10 1.90 29.00"), "");
});

test("scores photo clarity and compares image hashes", () => {
  const sharp = context.scorePhotoQuality({ sharpness: 900, contrast: 170, brightness: 190, glare: .01, longSide: 3000 });
  const blurry = context.scorePhotoQuality({ sharpness: 40, contrast: 60, brightness: 90, glare: .01, longSide: 900 });
  assert.equal(sharp.label, "Clear");
  assert.equal(blurry.label, "Poor");
  assert.ok(blurry.notes.includes("looks blurry"));
  assert.equal(context.hashDistance("ffffffffffffffff", "fffffffffffffffe"), 1);
  assert.equal(context.hashDistance("0000000000000000", "ffffffffffffffff"), 64);
});
