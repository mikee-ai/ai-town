/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as ads_candidates from "../ads/candidates.js";
import type * as ads_day from "../ads/day.js";
import type * as ads_httpApi from "../ads/httpApi.js";
import type * as ads_logic_auction from "../ads/logic/auction.js";
import type * as ads_logic_clicks from "../ads/logic/clicks.js";
import type * as ads_logic_ledger from "../ads/logic/ledger.js";
import type * as ads_logic_manageLogic from "../ads/logic/manageLogic.js";
import type * as ads_logic_money from "../ads/logic/money.js";
import type * as ads_logic_pricing from "../ads/logic/pricing.js";
import type * as ads_logic_slotToken from "../ads/logic/slotToken.js";
import type * as ads_logic_worldLogic from "../ads/logic/worldLogic.js";
import type * as ads_manage from "../ads/manage.js";
import type * as ads_seed from "../ads/seed.js";
import type * as ads_serve from "../ads/serve.js";
import type * as ads_world from "../ads/world.js";
import type * as agent_conversation from "../agent/conversation.js";
import type * as agent_embeddingsCache from "../agent/embeddingsCache.js";
import type * as agent_memory from "../agent/memory.js";
import type * as aiTown_agent from "../aiTown/agent.js";
import type * as aiTown_agentDescription from "../aiTown/agentDescription.js";
import type * as aiTown_agentInputs from "../aiTown/agentInputs.js";
import type * as aiTown_agentOperations from "../aiTown/agentOperations.js";
import type * as aiTown_conversation from "../aiTown/conversation.js";
import type * as aiTown_conversationMembership from "../aiTown/conversationMembership.js";
import type * as aiTown_game from "../aiTown/game.js";
import type * as aiTown_ids from "../aiTown/ids.js";
import type * as aiTown_inputHandler from "../aiTown/inputHandler.js";
import type * as aiTown_inputs from "../aiTown/inputs.js";
import type * as aiTown_insertInput from "../aiTown/insertInput.js";
import type * as aiTown_location from "../aiTown/location.js";
import type * as aiTown_main from "../aiTown/main.js";
import type * as aiTown_movement from "../aiTown/movement.js";
import type * as aiTown_player from "../aiTown/player.js";
import type * as aiTown_playerDescription from "../aiTown/playerDescription.js";
import type * as aiTown_world from "../aiTown/world.js";
import type * as aiTown_worldMap from "../aiTown/worldMap.js";
import type * as constants from "../constants.js";
import type * as crons from "../crons.js";
import type * as engine_abstractGame from "../engine/abstractGame.js";
import type * as engine_historicalObject from "../engine/historicalObject.js";
import type * as engine_queries from "../engine/queries.js";
import type * as geo_admin from "../geo/admin.js";
import type * as geo_adminHttp from "../geo/adminHttp.js";
import type * as geo_androidDevices from "../geo/androidDevices.js";
import type * as geo_androidDevicesLogic from "../geo/androidDevicesLogic.js";
import type * as geo_arc from "../geo/arc.js";
import type * as geo_arcVocab from "../geo/arcVocab.js";
import type * as geo_backfillWorld from "../geo/backfillWorld.js";
import type * as geo_calendarAndPhotos from "../geo/calendarAndPhotos.js";
import type * as geo_calendarAndPhotosLogic from "../geo/calendarAndPhotosLogic.js";
import type * as geo_characterComputers from "../geo/characterComputers.js";
import type * as geo_characterComputersLogic from "../geo/characterComputersLogic.js";
import type * as geo_chat from "../geo/chat.js";
import type * as geo_cohort from "../geo/cohort.js";
import type * as geo_cohortLogic from "../geo/cohortLogic.js";
import type * as geo_community from "../geo/community.js";
import type * as geo_communityForums from "../geo/communityForums.js";
import type * as geo_communityLogic from "../geo/communityLogic.js";
import type * as geo_communityOutlets from "../geo/communityOutlets.js";
import type * as geo_dayPlan from "../geo/dayPlan.js";
import type * as geo_deliverability from "../geo/deliverability.js";
import type * as geo_deliverabilityLogic from "../geo/deliverabilityLogic.js";
import type * as geo_director from "../geo/director.js";
import type * as geo_eventsLedger from "../geo/eventsLedger.js";
import type * as geo_fleetCollisionLogic from "../geo/fleetCollisionLogic.js";
import type * as geo_geometry from "../geo/geometry.js";
import type * as geo_gmailSignup from "../geo/gmailSignup.js";
import type * as geo_gmailSignupLogic from "../geo/gmailSignupLogic.js";
import type * as geo_groundedPresence from "../geo/groundedPresence.js";
import type * as geo_groundedPresenceLogic from "../geo/groundedPresenceLogic.js";
import type * as geo_identityVault from "../geo/identityVault.js";
import type * as geo_intent from "../geo/intent.js";
import type * as geo_intentLogic from "../geo/intentLogic.js";
import type * as geo_life from "../geo/life.js";
import type * as geo_lifeShapes from "../geo/lifeShapes.js";
import type * as geo_llm from "../geo/llm.js";
import type * as geo_llmTelemetry from "../geo/llmTelemetry.js";
import type * as geo_llmTelemetryLogic from "../geo/llmTelemetryLogic.js";
import type * as geo_localFeeds from "../geo/localFeeds.js";
import type * as geo_localFeedsLogic from "../geo/localFeedsLogic.js";
import type * as geo_locationHistory from "../geo/locationHistory.js";
import type * as geo_locationHistoryLogic from "../geo/locationHistoryLogic.js";
import type * as geo_nameBook from "../geo/nameBook.js";
import type * as geo_names from "../geo/names.js";
import type * as geo_nightdiary from "../geo/nightdiary.js";
import type * as geo_operatorAlerts from "../geo/operatorAlerts.js";
import type * as geo_parties from "../geo/parties.js";
import type * as geo_peerEmailGraph from "../geo/peerEmailGraph.js";
import type * as geo_peerEmailGraphLogic from "../geo/peerEmailGraphLogic.js";
import type * as geo_persona from "../geo/persona.js";
import type * as geo_polls from "../geo/polls.js";
import type * as geo_probe from "../geo/probe.js";
import type * as geo_queries from "../geo/queries.js";
import type * as geo_realComms from "../geo/realComms.js";
import type * as geo_realCommsNode from "../geo/realCommsNode.js";
import type * as geo_recaps from "../geo/recaps.js";
import type * as geo_reflect from "../geo/reflect.js";
import type * as geo_schedules from "../geo/schedules.js";
import type * as geo_seed from "../geo/seed.js";
import type * as geo_showbiz from "../geo/showbiz.js";
import type * as geo_sim from "../geo/sim.js";
import type * as geo_stalwartOutbox from "../geo/stalwartOutbox.js";
import type * as geo_stalwartOutboxLogic from "../geo/stalwartOutboxLogic.js";
import type * as geo_storm from "../geo/storm.js";
import type * as geo_teaser from "../geo/teaser.js";
import type * as geo_tinyLlm from "../geo/tinyLlm.js";
import type * as geo_townForum from "../geo/townForum.js";
import type * as geo_townForumLogic from "../geo/townForumLogic.js";
import type * as geo_townsfolk from "../geo/townsfolk.js";
import type * as geo_vaultCrypto from "../geo/vaultCrypto.js";
import type * as geo_verify from "../geo/verify.js";
import type * as geo_viewers from "../geo/viewers.js";
import type * as geo_voice from "../geo/voice.js";
import type * as geo_voiceCatalog from "../geo/voiceCatalog.js";
import type * as geo_voiceHttp from "../geo/voiceHttp.js";
import type * as geo_voiceProxy from "../geo/voiceProxy.js";
import type * as geo_warmupLogic from "../geo/warmupLogic.js";
import type * as geo_weather from "../geo/weather.js";
import type * as http from "../http.js";
import type * as init from "../init.js";
import type * as messages from "../messages.js";
import type * as music from "../music.js";
import type * as testing from "../testing.js";
import type * as util_FastIntegerCompression from "../util/FastIntegerCompression.js";
import type * as util_assertNever from "../util/assertNever.js";
import type * as util_asyncMap from "../util/asyncMap.js";
import type * as util_compression from "../util/compression.js";
import type * as util_geometry from "../util/geometry.js";
import type * as util_isSimpleObject from "../util/isSimpleObject.js";
import type * as util_llm from "../util/llm.js";
import type * as util_minheap from "../util/minheap.js";
import type * as util_object from "../util/object.js";
import type * as util_sleep from "../util/sleep.js";
import type * as util_types from "../util/types.js";
import type * as util_xxhash from "../util/xxhash.js";
import type * as web_web from "../web/web.js";
import type * as web_webLogic from "../web/webLogic.js";
import type * as world from "../world.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "ads/candidates": typeof ads_candidates;
  "ads/day": typeof ads_day;
  "ads/httpApi": typeof ads_httpApi;
  "ads/logic/auction": typeof ads_logic_auction;
  "ads/logic/clicks": typeof ads_logic_clicks;
  "ads/logic/ledger": typeof ads_logic_ledger;
  "ads/logic/manageLogic": typeof ads_logic_manageLogic;
  "ads/logic/money": typeof ads_logic_money;
  "ads/logic/pricing": typeof ads_logic_pricing;
  "ads/logic/slotToken": typeof ads_logic_slotToken;
  "ads/logic/worldLogic": typeof ads_logic_worldLogic;
  "ads/manage": typeof ads_manage;
  "ads/seed": typeof ads_seed;
  "ads/serve": typeof ads_serve;
  "ads/world": typeof ads_world;
  "agent/conversation": typeof agent_conversation;
  "agent/embeddingsCache": typeof agent_embeddingsCache;
  "agent/memory": typeof agent_memory;
  "aiTown/agent": typeof aiTown_agent;
  "aiTown/agentDescription": typeof aiTown_agentDescription;
  "aiTown/agentInputs": typeof aiTown_agentInputs;
  "aiTown/agentOperations": typeof aiTown_agentOperations;
  "aiTown/conversation": typeof aiTown_conversation;
  "aiTown/conversationMembership": typeof aiTown_conversationMembership;
  "aiTown/game": typeof aiTown_game;
  "aiTown/ids": typeof aiTown_ids;
  "aiTown/inputHandler": typeof aiTown_inputHandler;
  "aiTown/inputs": typeof aiTown_inputs;
  "aiTown/insertInput": typeof aiTown_insertInput;
  "aiTown/location": typeof aiTown_location;
  "aiTown/main": typeof aiTown_main;
  "aiTown/movement": typeof aiTown_movement;
  "aiTown/player": typeof aiTown_player;
  "aiTown/playerDescription": typeof aiTown_playerDescription;
  "aiTown/world": typeof aiTown_world;
  "aiTown/worldMap": typeof aiTown_worldMap;
  constants: typeof constants;
  crons: typeof crons;
  "engine/abstractGame": typeof engine_abstractGame;
  "engine/historicalObject": typeof engine_historicalObject;
  "engine/queries": typeof engine_queries;
  "geo/admin": typeof geo_admin;
  "geo/adminHttp": typeof geo_adminHttp;
  "geo/androidDevices": typeof geo_androidDevices;
  "geo/androidDevicesLogic": typeof geo_androidDevicesLogic;
  "geo/arc": typeof geo_arc;
  "geo/arcVocab": typeof geo_arcVocab;
  "geo/backfillWorld": typeof geo_backfillWorld;
  "geo/calendarAndPhotos": typeof geo_calendarAndPhotos;
  "geo/calendarAndPhotosLogic": typeof geo_calendarAndPhotosLogic;
  "geo/characterComputers": typeof geo_characterComputers;
  "geo/characterComputersLogic": typeof geo_characterComputersLogic;
  "geo/chat": typeof geo_chat;
  "geo/cohort": typeof geo_cohort;
  "geo/cohortLogic": typeof geo_cohortLogic;
  "geo/community": typeof geo_community;
  "geo/communityForums": typeof geo_communityForums;
  "geo/communityLogic": typeof geo_communityLogic;
  "geo/communityOutlets": typeof geo_communityOutlets;
  "geo/dayPlan": typeof geo_dayPlan;
  "geo/deliverability": typeof geo_deliverability;
  "geo/deliverabilityLogic": typeof geo_deliverabilityLogic;
  "geo/director": typeof geo_director;
  "geo/eventsLedger": typeof geo_eventsLedger;
  "geo/fleetCollisionLogic": typeof geo_fleetCollisionLogic;
  "geo/geometry": typeof geo_geometry;
  "geo/gmailSignup": typeof geo_gmailSignup;
  "geo/gmailSignupLogic": typeof geo_gmailSignupLogic;
  "geo/groundedPresence": typeof geo_groundedPresence;
  "geo/groundedPresenceLogic": typeof geo_groundedPresenceLogic;
  "geo/identityVault": typeof geo_identityVault;
  "geo/intent": typeof geo_intent;
  "geo/intentLogic": typeof geo_intentLogic;
  "geo/life": typeof geo_life;
  "geo/lifeShapes": typeof geo_lifeShapes;
  "geo/llm": typeof geo_llm;
  "geo/llmTelemetry": typeof geo_llmTelemetry;
  "geo/llmTelemetryLogic": typeof geo_llmTelemetryLogic;
  "geo/localFeeds": typeof geo_localFeeds;
  "geo/localFeedsLogic": typeof geo_localFeedsLogic;
  "geo/locationHistory": typeof geo_locationHistory;
  "geo/locationHistoryLogic": typeof geo_locationHistoryLogic;
  "geo/nameBook": typeof geo_nameBook;
  "geo/names": typeof geo_names;
  "geo/nightdiary": typeof geo_nightdiary;
  "geo/operatorAlerts": typeof geo_operatorAlerts;
  "geo/parties": typeof geo_parties;
  "geo/peerEmailGraph": typeof geo_peerEmailGraph;
  "geo/peerEmailGraphLogic": typeof geo_peerEmailGraphLogic;
  "geo/persona": typeof geo_persona;
  "geo/polls": typeof geo_polls;
  "geo/probe": typeof geo_probe;
  "geo/queries": typeof geo_queries;
  "geo/realComms": typeof geo_realComms;
  "geo/realCommsNode": typeof geo_realCommsNode;
  "geo/recaps": typeof geo_recaps;
  "geo/reflect": typeof geo_reflect;
  "geo/schedules": typeof geo_schedules;
  "geo/seed": typeof geo_seed;
  "geo/showbiz": typeof geo_showbiz;
  "geo/sim": typeof geo_sim;
  "geo/stalwartOutbox": typeof geo_stalwartOutbox;
  "geo/stalwartOutboxLogic": typeof geo_stalwartOutboxLogic;
  "geo/storm": typeof geo_storm;
  "geo/teaser": typeof geo_teaser;
  "geo/tinyLlm": typeof geo_tinyLlm;
  "geo/townForum": typeof geo_townForum;
  "geo/townForumLogic": typeof geo_townForumLogic;
  "geo/townsfolk": typeof geo_townsfolk;
  "geo/vaultCrypto": typeof geo_vaultCrypto;
  "geo/verify": typeof geo_verify;
  "geo/viewers": typeof geo_viewers;
  "geo/voice": typeof geo_voice;
  "geo/voiceCatalog": typeof geo_voiceCatalog;
  "geo/voiceHttp": typeof geo_voiceHttp;
  "geo/voiceProxy": typeof geo_voiceProxy;
  "geo/warmupLogic": typeof geo_warmupLogic;
  "geo/weather": typeof geo_weather;
  http: typeof http;
  init: typeof init;
  messages: typeof messages;
  music: typeof music;
  testing: typeof testing;
  "util/FastIntegerCompression": typeof util_FastIntegerCompression;
  "util/assertNever": typeof util_assertNever;
  "util/asyncMap": typeof util_asyncMap;
  "util/compression": typeof util_compression;
  "util/geometry": typeof util_geometry;
  "util/isSimpleObject": typeof util_isSimpleObject;
  "util/llm": typeof util_llm;
  "util/minheap": typeof util_minheap;
  "util/object": typeof util_object;
  "util/sleep": typeof util_sleep;
  "util/types": typeof util_types;
  "util/xxhash": typeof util_xxhash;
  "web/web": typeof web_web;
  "web/webLogic": typeof web_webLogic;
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
