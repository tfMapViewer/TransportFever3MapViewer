import type {NetworkFacts} from '../../shared/network-facts.ts';
import type {StationCatchment} from '../../shared/types.ts';
export interface CapturedStationCatchment {
  groupId: number;
  name: string;
  pos?: [number, number];
  circles: StationCatchment[];
  acceptsCargo?: boolean;
}
export function collectLineFacts(reader: {
  streetPairs:Set<string>; version: number; counts: Map<number, number>; railSignals: Set<number>;
  ents: {n: number; live(id: number): boolean; types(id: number): number[]; get(id: number, type: number): number | undefined};
  names: {type: number; of(id: number): string | null};
  positions?: (type: number) => Iterable<number>;
  size: number; hits(byte: number): Iterable<number>;
  U(offset: number): number; F(offset: number): number; B(offset: number): number;
  centers(ids: Set<number>): Map<number, [number, number]> | null;
  onStationCatchments?: (entries: CapturedStationCatchment[]) => void;
}): NetworkFacts | null;
