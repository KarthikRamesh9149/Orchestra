type Limits = { decodedBytes:number; objectBytes:number; keys:number; files:number; helperBytes:number; headerBytes:number; archiveBytes:number };
type Input = { root:string; limits:Limits; dumpBytes:number };
type Queue = {
 dbsize():Promise<number>;
 scan(cursor:string,command:'COUNT',limit:number):Promise<[string,string[]]>;
 dumpBuffer(key:string):Promise<Buffer|null>;
 pttl(key:string):Promise<number>;
};
type Entry = { key:string; hash:string };
type Snapshot = { files:Array<Entry & {body:string}>; keys:Array<{key:string;dump:string;expires:number|null}> };
type Usage = { fileCount:number; keyCount:number; decodedBytes:number; wireBytes:number };
export function recoverySnapshot(input:Input & {capture:true},redis?:Queue):Promise<Snapshot>;
export function recoverySnapshot(input:Input & {capture:false},redis?:Queue):Promise<Usage>;
export function quarantineTransfers(input:{root:string;attempt:string;limits:Limits;wireBytes:number;dumpBytes:number;files:Entry[]}):Promise<void>;
