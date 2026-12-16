import { RegionBox } from "./parsed-document";

export interface VisionFallbackOptions {
  minPageTextChars: number;
  minPageInkRatio: number;
  minPictureTextChars: number;
  minPictureAreaRatio: number;
  repeatedPictureMinPages: number;
  repeatedTextMinPages: number;
  repeatedTextMaxChars: number;
}

export type VisionCandidateKind = "page" | "picture" | "table" | "formula";

export interface VisionCandidate {
  kind: VisionCandidateKind;
  page: number;
  bbox: RegionBox;
  selfRef?: string;
  reason: string;
}

export interface VisionEnrichment {
  page: number;
  bbox: RegionBox;
  kind: VisionCandidateKind;
  targetRef?: string;
  text: string;
}
