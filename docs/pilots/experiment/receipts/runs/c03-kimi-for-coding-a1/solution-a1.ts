class FormatError extends Error {
  constructor() {
    super('非法 RLE 编码');
    this.name = 'FormatError';
  }
}

export function runLengthEncode(input: string): string {
  const runs: Array<[number, string]> = [];

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    const previous = runs[runs.length - 1];

    if (previous !== undefined && previous[1] === char) {
      previous[0] += 1;
    } else {
      runs.push([1, char]);
    }
  }

  return JSON.stringify(runs);
}

export function runLengthDecode(encoded: string): string {
  let runs: unknown;

  try {
    runs = JSON.parse(encoded);
  } catch {
    throw new FormatError();
  }

  if (!Array.isArray(runs)) {
    throw new FormatError();
  }

  let output = '';
  for (const run of runs) {
    if (
      !Array.isArray(run) ||
      run.length !== 2 ||
      typeof run[0] !== 'number' ||
      !Number.isInteger(run[0]) ||
      run[0] <= 0 ||
      typeof run[1] !== 'string' ||
      run[1].length !== 1
    ) {
      throw new FormatError();
    }

    output += run[1].repeat(run[0]);
  }

  return output;
}
