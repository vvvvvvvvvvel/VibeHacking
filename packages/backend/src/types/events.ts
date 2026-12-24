import type { DefineEvents } from "caido:plugin";
import type { BackendEvents as SharedEvents } from "shared";

export type BackendEvents = DefineEvents<SharedEvents>;
