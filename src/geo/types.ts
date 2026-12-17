export type HubWeather = {
  hubSlug: string;
  tempF: number;
  feelsLikeF: number;
  condition: string;
  weatherCode: number;
  isRaining: boolean;
  windMph: number;
  humidity: number;
  isDaylight: boolean;
  updatedAt: number;
};

export type HubSummary = {
  order?: number;
  slug: string;
  name: string;
  city: string;
  state: string;
  region: string;
  address: string;
  lat: number;
  lng: number;
  blurb: string;
  agentCount: number;
  placeCount: number;
  loopMeters: number;
  weather?: HubWeather | null;
  topPlaces: { name: string; kind: string; lat: number; lng: number }[];
};

export type Place = {
  id: string;
  name: string;
  kind: string;
  label?: string;
  address: string;
  lat: number;
  lng: number;
  osm?: string;
  distanceFromOffice?: number;
};

export type Leg = {
  from: number;
  to: number;
  distanceM: number;
  durationS: number;
  shape: number[][];
};

export type HubDetail = {
  _id?: string;
  order?: number;
  slug: string;
  name: string;
  city: string;
  state: string;
  region: string;
  address: string;
  lat: number;
  lng: number;
  blurb: string;
  displayName: string;
  home: { lat: number; lng: number; name: string };
  places: Place[];
  stops: { name: string; lat: number; lng: number }[];
  legs: Leg[];
  agentCount: number;
  loopMeters: number;
};

export type DayStop = {
  placeId: string;
  placeName: string;
  kind: string;
  arrive: number;
  depart: number;
  leg: number;
  reverse?: boolean;
  activity?: string;
};

export type Persona = {
  characterfile: {
    bio: string[];
    lore: string[];
    knowledge: string[];
    style: { all: string[]; chat: string[] };
    secrets: string[];
  };
  protocolMarkdown: string;
  bigFive: {
    openness: number;
    conscientiousness: number;
    extraversion: number;
    agreeableness: number;
    neuroticism: number;
  };
  aspects: { name: string; score: number }[];
  revisions: { at: number; note: string }[];
  generatedAt: number;
  generatedBy: string;
};

export type Resident = {
  _id?: string;
  idx: number;
  channelNumber?: number;
  name: string;
  age: number;
  role: string;
  workplace: string;
  bio: string;
  traits: string[];
  color: string;
  avatar: string;
  day: DayStop[];
  weekendDay?: DayStop[];
  homeName: string;
  homeLat: number;
  homeLng: number;
  archetype?: string;
  showTitle?: string;
  currentGoal?: string;
  favoritePlaceId?: string;
  favoritePlaceName?: string;
  /** A live arc/storyline beat: `statusAt` shows this resident at the beat venue. */
  currentIntent?: unknown;
  householdNote?: string;
  contactEmail?: string;
  phone?: string;
  googleEmail?: string;
  googleAttached?: boolean;
  locationHistoryAttached?: boolean;
  lastGpsLat?: number;
  lastGpsLng?: number;
  lastGpsPlace?: string;
  lastGpsAt?: number;
  esimAttached?: boolean;
  androidDeviceAttached?: boolean;
  handsetModel?: string;
  googleCalendarId?: string;
  website?: string;
  socials?: { network: string; handle: string; url?: string }[];
  adminNotes?: string;
  profileUpdatedAt?: number;
  persona?: Persona;
  mood?: string;
  currentActivity?: string;
  currentThought?: string;
};

export type ChannelEntry = {
  _id: string;
  channelNumber: number;
  hubSlug: string;
  hubName: string;
  idx: number;
  name: string;
  age: number;
  role: string;
  workplace: string;
  color: string;
  avatar: string;
  homeName: string;
  archetype?: string;
  showTitle?: string;
  favoritePlaceName?: string;
  day: DayStop[];
  weekendDay?: DayStop[];
};

export type ChannelsDirectory = {
  channels: ChannelEntry[];
  states: {
    channelNumber: number;
    mood: string;
    moodScore: number;
    currentActivity: string;
    currentThought: string;
    lastThoughtAt: number;
  }[];
  weatherBySlug: Record<
    string,
    { tempF: number; condition: string; isRaining: boolean; isDaylight: boolean }
  >;
  activeKeys: string[];
};

export type NeighborLite = {
  idx: number;
  channelNumber: number;
  name: string;
  role: string;
  color: string;
  avatar: string;
  day: DayStop[];
  weekendDay?: DayStop[];
  homeName: string;
  homeLat: number;
  homeLng: number;
  /** The same consequence field the star carries, so a beat moves the crowd too. */
  currentIntent?: unknown;
};

export type ResidentStateDoc = {
  hubSlug: string;
  idx: number;
  channelNumber: number;
  energy: number;
  hunger: number;
  social: number;
  focus: number;
  mood: string;
  moodScore: number;
  currentActivity: string;
  currentThought: string;
  lastPlaceName: string;
  lastThoughtAt: number;
  watchedUntil: number;
  nudgePrompt?: string;
  updatedAt: number;
};

export type ChatTranscript = {
  _id?: string;
  hubSlug?: string;
  hubName: string;
  placeName: string;
  kind: string;
  names: string[];
  agentKeys?: string[];
  transcript: { speaker: string; text: string }[];
  simMinute: number;
  createdAt?: number;
};

export type FeedPost = {
  _id: string;
  hubSlug: string;
  hubName: string;
  idx: number;
  channelNumber: number;
  authorName: string;
  kind: string;
  targetIdx?: number;
  targetName?: string;
  placeName: string;
  text: string;
  mood?: string;
  simMinute: number;
  createdAt: number;
};

export type MemoryDoc = {
  _id: string;
  kind: string;
  text: string;
  importance: number;
  withIdx?: number;
  withName?: string;
  placeName?: string;
  simMinute: number;
  createdAt: number;
};

export type RelationshipEdge = {
  _id: string;
  otherIdx: number;
  otherName: string;
  otherChannel: number;
  otherRole: string;
  otherColor: string;
  otherAvatar: string;
  label: string;
  affinity: number;
  familiarity: number;
  summary: string;
  lastChatAt: number;
};

export type TownEvent = {
  _id: string;
  externalId?: string;
  severity?: string;
  source?: string;
  hubSlug: string;
  hubName: string;
  title: string;
  description: string;
  kind: string;
  placeName?: string;
  activeUntil: number;
  createdAt: number;
};

export type LocalFeedItem = {
  _id: string;
  externalId: string;
  source: string;
  hubSlug: string;
  title: string;
  summary: string;
  severity: string;
  url: string;
  publishedAt: number;
  expiresAt: number;
};

export type WatchChannelPayload = {
  resident: Resident & { channelNumber: number };
  hub: HubDetail;
  weather: HubWeather | null;
  state: ResidentStateDoc | null;
  memories: MemoryDoc[];
  relationships: RelationshipEdge[];
  feed: FeedPost[];
  hubFeed: FeedPost[];
  chats: ChatTranscript[];
  events: TownEvent[];
  neighbors: NeighborLite[];
};

export type ViewMode = 'tv' | 'multicam' | 'guide' | 'map' | 'admin' | 'web' | 'forum' | 'ads';

export function formatCh(n: number) {
  return `CH ${String(n).padStart(4, '0')}`;
}
