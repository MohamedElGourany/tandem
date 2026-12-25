export { Doc, randomClient, type Anchor, type DocOptions, type Origin, type TextChange } from "./doc.ts";
export { History, type Version } from "./history.ts";
export { UndoManager, type UndoOptions } from "./undo.ts";
export {
  decodeState,
  decodeUpdate,
  encodeState,
  encodeUpdate,
  FormatError,
  type Id,
  type Op,
  type StateVector,
} from "./wire.ts";
