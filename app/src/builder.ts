// Base Builder Code (ERC-8021): every transaction this app sends, or prepares for a visitor's
// wallet, ends with this suffix so Base can attribute it to the project. Contracts ignore
// extra calldata, so it changes nothing else. Override with PIGGY_BUILDER_CODE.
import { concat, toHex, type Hex } from "viem";

export const BUILDER_CODE = process.env.PIGGY_BUILDER_CODE || "bc_4528vzrb";
const MARKER: Hex = "0x80218021802180218021802180218021";
// the code as ASCII, its length (1 byte), schema id 0 (1 byte), then the 16-byte marker
export const BUILDER_SUFFIX: Hex = concat([toHex(BUILDER_CODE), toHex(BUILDER_CODE.length, { size: 1 }), "0x00", MARKER]);
export const withBuilderCode = (data: Hex): Hex => concat([data, BUILDER_SUFFIX]);
