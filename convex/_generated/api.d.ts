/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as agent_conversation from "../agent/conversation.js";
import type * as agent_embeddingsCache from "../agent/embeddingsCache.js";
import type * as agent_memory from "../agent/memory.js";
import type * as aiTown_agentOperations from "../aiTown/agentOperations.js";
import type * as aiTown_game from "../aiTown/game.js";
import type * as aiTown_insertInput from "../aiTown/insertInput.js";
import type * as aiTown_main from "../aiTown/main.js";
import type * as crons from "../crons.js";
import type * as engine_abstractGame from "../engine/abstractGame.js";
import type * as engine_queries from "../engine/queries.js";
import type * as geo_admin from "../geo/admin.js";
import type * as geo_androidDevices from "../geo/androidDevices.js";
import type * as geo_arc from "../geo/arc.js";
import type * as geo_calendarAndPhotos from "../geo/calendarAndPhotos.js";
import type * as geo_chat from "../geo/chat.js";
import type * as geo_director from "../geo/director.js";
import type * as geo_eventsLedger from "../geo/eventsLedger.js";
import type * as geo_life from "../geo/life.js";
import type * as geo_locationHistory from "../geo/locationHistory.js";
import type * as geo_nightdiary from "../geo/nightdiary.js";
import type * as geo_parties from "../geo/parties.js";
import type * as geo_persona from "../geo/persona.js";
import type * as geo_polls from "../geo/polls.js";
import type * as geo_probe from "../geo/probe.js";
import type * as geo_queries from "../geo/queries.js";
import type * as geo_realComms from "../geo/realComms.js";
import type * as geo_realCommsNode from "../geo/realCommsNode.js";
import type * as geo_recaps from "../geo/recaps.js";
import type * as geo_reflect from "../geo/reflect.js";
import type * as geo_seed from "../geo/seed.js";
import type * as geo_showbiz from "../geo/showbiz.js";
import type * as geo_sim from "../geo/sim.js";
import type * as geo_storm from "../geo/storm.js";
import type * as geo_teaser from "../geo/teaser.js";
import type * as geo_viewers from "../geo/viewers.js";
import type * as geo_weather from "../geo/weather.js";
import type * as init from "../init.js";
import type * as messages from "../messages.js";
import type * as music from "../music.js";
import type * as testing from "../testing.js";
import type * as world from "../world.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "agent/conversation": typeof agent_conversation;
  "agent/embeddingsCache": typeof agent_embeddingsCache;
  "agent/memory": typeof agent_memory;
  "aiTown/agentOperations": typeof aiTown_agentOperations;
  "aiTown/game": typeof aiTown_game;
  "aiTown/insertInput": typeof aiTown_insertInput;
  "aiTown/main": typeof aiTown_main;
  crons: typeof crons;
  "engine/abstractGame": typeof engine_abstractGame;
  "engine/queries": typeof engine_queries;
  "geo/admin": typeof geo_admin;
  "geo/androidDevices": typeof geo_androidDevices;
  "geo/arc": typeof geo_arc;
  "geo/calendarAndPhotos": typeof geo_calendarAndPhotos;
  "geo/chat": typeof geo_chat;
  "geo/director": typeof geo_director;
  "geo/eventsLedger": typeof geo_eventsLedger;
  "geo/life": typeof geo_life;
  "geo/locationHistory": typeof geo_locationHistory;
  "geo/nightdiary": typeof geo_nightdiary;
  "geo/parties": typeof geo_parties;
  "geo/persona": typeof geo_persona;
  "geo/polls": typeof geo_polls;
  "geo/probe": typeof geo_probe;
  "geo/queries": typeof geo_queries;
  "geo/realComms": typeof geo_realComms;
  "geo/realCommsNode": typeof geo_realCommsNode;
  "geo/recaps": typeof geo_recaps;
  "geo/reflect": typeof geo_reflect;
  "geo/seed": typeof geo_seed;
  "geo/showbiz": typeof geo_showbiz;
  "geo/sim": typeof geo_sim;
  "geo/storm": typeof geo_storm;
  "geo/teaser": typeof geo_teaser;
  "geo/viewers": typeof geo_viewers;
  "geo/weather": typeof geo_weather;
  init: typeof init;
  messages: typeof messages;
  music: typeof music;
  testing: typeof testing;
  world: typeof world;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
