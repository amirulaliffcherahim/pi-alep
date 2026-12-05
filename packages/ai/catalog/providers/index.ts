// Every built-in provider catalog. Add new providers here.

import type { ProviderDefinition } from "../define.ts";
import agy from "./agy.ts";
import deepseek from "./deepseek.ts";
import nineRouter from "./nine-router.ts";
import venice from "./venice.ts";
import vibe from "./vibe.ts";

export const PROVIDERS: readonly ProviderDefinition[] = [agy, vibe, deepseek, nineRouter, venice];
