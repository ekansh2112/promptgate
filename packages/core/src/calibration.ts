import fs from 'fs/promises';
import YAML from 'yaml';
import { z } from 'zod';

export const CalibrationLabelSchema = z.object({
  promptName: z.string(),
  caseName: z.string(),
  output: z.string(),
  label: z.enum(['good', 'bad']),
});

export type CalibrationLabel = z.infer<typeof CalibrationLabelSchema>;

export const CalibrationFileSchema = z.array(CalibrationLabelSchema);

export async function loadCalibrationLabels(
  filePath: string
): Promise<CalibrationLabel[]> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const parsed = YAML.parse(content);
    return CalibrationFileSchema.parse(parsed);
  } catch (error) {
    return [];
  }
}

export interface JudgedCase {
  promptName: string;
  caseName: string;
  baseOutput: string;
  headOutput: string;
  judgePreferred: 'base' | 'head' | 'tie';
}

export interface JudgeAgreement {
  /** Share of compared labels where the judge agreed with the human, 0-100. */
  agreementPercentage: number;
  /** Labels the judge could be compared on. */
  totalCases: number;
  /** Matched labels left out because the judge called a tie. */
  inconclusive: number;
}

const normalize = (text: string) => text.trim();

/**
 * Compares the pairwise judge with human labels.
 *
 * A label names one output, by its exact text, for a prompt and case. "good"
 * means the judge should prefer that output over the other version's; "bad"
 * means it should prefer the other one. A label only counts when its text
 * matches the base or head output of this run, so a label written for an
 * older output never counts. Ties carry no preference, so they are reported
 * as inconclusive instead of being counted as agreement.
 */
export function calculateJudgeAgreement(
  labels: CalibrationLabel[],
  judgedCases: JudgedCase[]
): JudgeAgreement {
  let agreements = 0;
  let comparisons = 0;
  let inconclusive = 0;

  for (const label of labels) {
    const labeled = normalize(label.output);
    if (!labeled) continue;

    const match = judgedCases.find(
      (c) =>
        c.promptName === label.promptName &&
        c.caseName === label.caseName &&
        (normalize(c.headOutput) === labeled ||
          normalize(c.baseOutput) === labeled)
    );
    if (!match) continue;

    if (match.judgePreferred === 'tie') {
      inconclusive++;
      continue;
    }

    // If base and head are identical the label can't tell them apart.
    if (normalize(match.baseOutput) === normalize(match.headOutput)) {
      inconclusive++;
      continue;
    }

    const labeledSide = normalize(match.headOutput) === labeled ? 'head' : 'base';
    const judgeSaysGood = match.judgePreferred === labeledSide;
    const humanSaysGood = label.label === 'good';

    comparisons++;
    if (judgeSaysGood === humanSaysGood) {
      agreements++;
    }
  }

  return {
    agreementPercentage: comparisons === 0 ? 0 : (agreements / comparisons) * 100,
    totalCases: comparisons,
    inconclusive,
  };
}
