import './util';
import { describe, test } from 'vitest';
import { assert } from 'chai';

import { schema, t, Encoder, Reflection, type SchemaType } from '@colyseus/schema';

import { SchemaSerializer } from '../src/serializer/SchemaSerializer.ts';

// setState = "make the client state equal this snapshot": a full state is
// authoritative, so entries it doesn't contain are reconciled away (the old
// additive behavior left ghosts after a reconnect). Patches stay additive.

const Entity = schema({ name: t.string().default(''), hp: t.number().default(0) }, 'ResyncEntity');
type Entity = SchemaType<typeof Entity>;
const State = schema({ entities: t.map(Entity) }, 'ResyncState');
type State = SchemaType<typeof State>;

describe('SchemaSerializer setState reconciliation', () => {
    test('setState prunes ghosts and keeps survivor identity; patches stay additive', () => {
        const state = new State();
        const encoder = new Encoder(state);
        state.entities.set('e1', new Entity().assign({ name: 'one', hp: 10 }));
        state.entities.set('e2', new Entity().assign({ name: 'two', hp: 20 }));

        const serializer = new SchemaSerializer();
        serializer.handshake(Reflection.encode(encoder));
        serializer.setState(encoder.encodeAll());
        const decoded = serializer.getState() as State;
        assert.strictEqual(decoded.entities.size, 2);
        const survivor = decoded.entities.get('e1');

        // offline: e2 dies; its DELETE patch is never delivered
        state.entities.delete('e2');
        encoder.encode(); encoder.discardChanges();

        // rejoin full state: ghost reconciled away, survivor keeps identity
        serializer.setState(encoder.encodeAll());
        assert.strictEqual(decoded.entities.size, 1);
        assert.strictEqual(decoded.entities.get('e1'), survivor);

        // patches remain additive: one not mentioning e1 must not touch it
        state.entities.set('e3', new Entity().assign({ name: 'three' }));
        serializer.patch(encoder.encode());
        encoder.discardChanges();
        assert.strictEqual(decoded.entities.size, 2);
        assert.strictEqual(decoded.entities.get('e1'), survivor);
    });
});

// reconnect-flow: client at v5 goes offline, server advances to v18,
// snapshot of v18 arrives, then delta v19 — the delta must not resurrect
// entities deleted between v5 and v18. Callbacks must fire only for
// objects that ultimately exist.

const Item = schema({ tag: t.string().default('') }, 'ResyncItem');
type Item = SchemaType<typeof Item>;
const Bag = schema({ items: t.array(Item) }, 'ResyncBag');
type Bag = SchemaType<typeof Bag>;
const RfState = schema({
    players: t.map(Bag),
    score: t.number().default(0),
}, 'ResyncRfState');
type RfState = SchemaType<typeof RfState>;

describe('reconnect-flow: v5→offline→v18→snapshot→delta→query', () => {
    test('delta after snapshot does not resurrect a ghost', () => {
        // --- Server-side: the canonical state ---
        const canonical = new RfState();
        const enc = new Encoder(canonical);

        // v5: two players each with items
        const p1 = new Bag().assign({ items: [new Item().assign({ tag: 'a' }), new Item().assign({ tag: 'b' })] });
        const p2 = new Bag().assign({ items: [new Item().assign({ tag: 'c' })] });
        canonical.players.set('p1', p1);
        canonical.players.set('p2', p2);
        canonical.score = 100;

        // --- Client at v5: full state applied ---
        const ser = new SchemaSerializer();
        ser.handshake(Reflection.encode(enc));
        ser.setState(enc.encodeAll());
        const decoded = ser.getState() as RfState;
        assert.strictEqual(decoded.players.size, 2);
        const survivorP1 = decoded.players.get('p1');
        assert.strictEqual(survivorP1!.items.length, 2);
        assert.strictEqual(decoded.score, 100);

        // --- Client goes OFFLINE ---
        // Server v6..v18 mutations:
        //   - p2 leaves (deleted)
        //   - p1 loses item 'a', gains item 'd'
        //   - score increments to 112
        canonical.players.delete('p2');
        const p1canon = canonical.players.get('p1')!;
        p1canon.items.shift();                          // drop 'a'  (index 0)
        p1canon.items.push(new Item().assign({ tag: 'd' }));
        canonical.score = 112;
        enc.encode(); enc.discardChanges();              // drain offline changes

        // --- RECONNECT: snapshot of v18 ---
        ser.setState(enc.encodeAll());
        assert.strictEqual(decoded.players.size, 1, 'p2 ghost pruned');
        assert.strictEqual(decoded.players.get('p1'), survivorP1, 'p1 identity preserved');
        assert.strictEqual(decoded.score, 112);
        const p1Decoded = decoded.players.get('p1')!;
        assert.strictEqual(p1Decoded.items.length, 2);
        assert.strictEqual(p1Decoded.items[0].tag, 'b');
        assert.strictEqual(p1Decoded.items[1].tag, 'd');

        // --- DELTA v19: p1 gains item 'e', score → 113 ---
        p1canon.items.push(new Item().assign({ tag: 'e' }));
        canonical.score = 113;
        ser.patch(enc.encode());
        enc.discardChanges();

        // --- QUERY: ghost p2 must NOT reappear ---
        assert.strictEqual(decoded.players.size, 1, 'p2 ghost NOT resurrected by delta');
        assert.strictEqual(decoded.score, 113);
        const p1Final = decoded.players.get('p1')!;
        assert.strictEqual(p1Final.items.length, 3);
        assert.strictEqual(p1Final.items[0].tag, 'b');
        assert.strictEqual(p1Final.items[1].tag, 'd');
        assert.strictEqual(p1Final.items[2].tag, 'e');
    });

    test('snapshot reconciliation prunes ghost and delta does not resurrect it', () => {
        const canonical = new RfState();
        const enc = new Encoder(canonical);

        canonical.players.set('p1', new Bag().assign({ items: [new Item().assign({ tag: 'a' })] }));
        canonical.players.set('p2', new Bag().assign({ items: [new Item().assign({ tag: 'b' })] }));

        const ser = new SchemaSerializer();
        ser.handshake(Reflection.encode(enc));
        ser.setState(enc.encodeAll());

        const decoded = ser.getState() as RfState;
        assert.strictEqual(decoded.players.size, 2);
        const survivorP2 = decoded.players.get('p2');

        // OFFLINE: p1 removed, p3 added
        canonical.players.delete('p1');
        canonical.players.set('p3', new Bag().assign({ items: [new Item().assign({ tag: 'c' })] }));
        enc.encode(); enc.discardChanges();

        // RECONNECT snapshot
        ser.setState(enc.encodeAll());

        // Ghost p1 removed structurally; p2 identity preserved; p3 added
        assert.strictEqual(decoded.players.size, 2);
        assert.strictEqual(decoded.players.get('p2'), survivorP2, 'p2 identity preserved');
        assert.isDefined(decoded.players.get('p3'));
        assert.isUndefined(decoded.players.get('p1'), 'p1 ghost removed');

        // DELTA: p4 added, p2 nested changed
        canonical.players.set('p4', new Bag().assign({ items: [new Item().assign({ tag: 'd' })] }));
        const p2canon = canonical.players.get('p2')!;
        p2canon.items.push(new Item().assign({ tag: 'b2' }));
        ser.patch(enc.encode());
        enc.discardChanges();

        // Delta applied: p4 added, p2 updated, no ghost p1
        assert.strictEqual(decoded.players.size, 3, 'p2, p3, p4 — no ghost p1');
        assert.strictEqual(decoded.players.get('p2'), survivorP2, 'p2 identity preserved');
        assert.isDefined(decoded.players.get('p4'));
        assert.isUndefined(decoded.players.get('p1'), 'ghost p1 NOT resurrected');
        const p2Decoded = decoded.players.get('p2')!;
        assert.strictEqual(p2Decoded.items.length, 2, 'nested delta applied');
        assert.strictEqual(p2Decoded.items[1].tag, 'b2');
    });
});
