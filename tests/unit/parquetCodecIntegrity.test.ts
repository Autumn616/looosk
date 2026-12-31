import { describe, expect, it } from 'vitest';
import {
  type ParquetCodecName,
  type ParquetColumnSchema,
  hasNativeZstd,
  isParquetBuffer,
  readParquetTable,
  writeParquetTable,
} from '../../src/lib/parquetCodec.ts';

const CRM_SCHEMA: ParquetColumnSchema[] = [
  { name: 'record_id', type: 'UTF8', nullable: false },
  { name: 'workspace_id', type: 'UTF8', nullable: false },
  { name: 'owner_uid', type: 'UTF8', nullable: true },
  { name: 'revision', type: 'INT64', nullable: false },
  { name: 'big_seq', type: 'INT64', nullable: true },
  { name: 'deal_value', type: 'DOUBLE', nullable: true },
  { name: 'is_deleted', type: 'BOOLEAN', nullable: false },
  { name: 'updated_at', type: 'UTF8', nullable: false },
  { name: 'data_json', type: 'UTF8', nullable: true },
];

describe('Parquet Codec Integrity & Compatibility', () => {
  const codecs: ParquetCodecName[] = hasNativeZstd()
    ? ['UNCOMPRESSED', 'GZIP', 'ZSTD']
    : ['UNCOMPRESSED', 'GZIP'];

  for (const codec of codecs) {
    it(`round-trips mixed types, nulls, Unicode, BigInt INT64, DOUBLE precision, booleans, and nested JSON (${codec})`, () => {
      const largeNote = 'A'.repeat(120_000) + '—日本語🚀';
      const nestedPayload = {
        firstName: 'Élise',
        lastName: 'مُحَمَّد',
        tags: ['vip', 'enterprise', '日本語'],
        customFields: {
          score: 98.7654321,
          active: true,
          nested: { a: [1, null, { b: 'ok' }] },
        },
        note: largeNote,
      };
      const rows = [
        {
          record_id: 'ct_1',
          workspace_id: 'ws_pq_1',
          owner_uid: 'uid_admin',
          revision: 1,
          big_seq: 9007199254740993n, // > Number.MAX_SAFE_INTEGER
          deal_value: 123456.7890123,
          is_deleted: false,
          updated_at: '2026-12-31T10:15:30.123Z',
          data_json: JSON.stringify(nestedPayload),
        },
        {
          record_id: 'ct_2',
          workspace_id: 'ws_pq_1',
          owner_uid: null,
          revision: 2,
          big_seq: -9007199254740995n,
          deal_value: -0.0,
          is_deleted: true,
          updated_at: '2026-12-31T11:00:00.000Z',
          data_json: null,
        },
        {
          record_id: 'ct_3',
          workspace_id: 'ws_pq_1',
          owner_uid: undefined, // missing optional field
          revision: 3,
          big_seq: 42,
          deal_value: 0,
          is_deleted: false,
          updated_at: '2026-12-31T12:00:00.000Z',
          data_json: JSON.stringify({ empty: '', arr: [], flag: false }),
        },
      ];

      const written = writeParquetTable({
        schema: CRM_SCHEMA,
        rows,
        codec,
        keyValueMetadata: {
          veylo_workspace_id: 'ws_pq_1',
          veylo_schema_version: '2',
        },
      });

      expect(isParquetBuffer(written.bytes)).toBe(true);
      expect(written.numRows).toBe(3);
      expect(written.codec).toBe(codec);
      expect(written.sha256).toMatch(/^[a-f0-9]{64}$/);

      const decoded = readParquetTable(written.bytes);
      expect(decoded.sha256).toBe(written.sha256);
      expect(decoded.metadata.numRows).toBe(3);
      expect(decoded.metadata.codec).toBe(codec);
      expect(decoded.metadata.keyValueMetadata).toEqual({
        veylo_workspace_id: 'ws_pq_1',
        veylo_schema_version: '2',
      });
      expect(decoded.rows).toHaveLength(3);

      expect(decoded.rows[0].big_seq).toBe(9007199254740993n);
      expect(decoded.rows[0].deal_value).toBeCloseTo(123456.7890123, 7);
      expect(decoded.rows[0].is_deleted).toBe(false);
      expect(JSON.parse(String(decoded.rows[0].data_json))).toEqual(nestedPayload);

      expect(decoded.rows[1].owner_uid).toBeNull();
      expect(decoded.rows[1].big_seq).toBe(-9007199254740995n);
      expect(decoded.rows[1].is_deleted).toBe(true);
      expect(decoded.rows[1].data_json).toBeNull();

      expect(decoded.rows[2].owner_uid).toBeNull();
      expect(decoded.rows[2].big_seq).toBe(42);
      expect(decoded.rows[2].deal_value).toBe(0);
    });
  }

  it('writes clean empty Parquet files with 0 row groups', () => {
    const written = writeParquetTable({
      schema: CRM_SCHEMA,
      rows: [],
      codec: 'GZIP',
    });
    expect(isParquetBuffer(written.bytes)).toBe(true);
    const decoded = readParquetTable(written.bytes);
    expect(decoded.metadata.numRows).toBe(0);
    expect(decoded.rows).toEqual([]);
    expect(decoded.metadata.schema).toEqual(CRM_SCHEMA);
  });

  it('handles larger datasets (500 rows) with mixed nulls and Unicode accurately', () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({
      record_id: `rec_${i}`,
      workspace_id: 'ws_large',
      owner_uid: i % 3 === 0 ? null : `uid_${i % 5}`,
      revision: i + 1,
      big_seq: i % 2 === 0 ? i * 1000 : null,
      deal_value: i % 4 === 0 ? null : Number((i * 19.99).toFixed(2)),
      is_deleted: i % 7 === 0,
      updated_at: new Date(Date.UTC(2026, 11, 31, 0, i)).toISOString(),
      data_json: JSON.stringify({ idx: i, label: `Client ${i} — café 🌟` }),
    }));
    const written = writeParquetTable({ schema: CRM_SCHEMA, rows, codec: 'GZIP' });
    const decoded = readParquetTable(written.bytes);
    expect(decoded.rows).toHaveLength(500);
    expect(decoded.rows[0].record_id).toBe('rec_0');
    expect(decoded.rows[0].owner_uid).toBeNull();
    expect(decoded.rows[499].record_id).toBe('rec_499');
    expect(JSON.parse(String(decoded.rows[499].data_json)).label).toBe('Client 499 — café 🌟');
  });

  it('preserves backward compatibility when older Parquet files lack newly added optional fields', () => {
    const v1Schema: ParquetColumnSchema[] = [
      { name: 'record_id', type: 'UTF8', nullable: false },
      { name: 'data_json', type: 'UTF8', nullable: true },
    ];
    const written = writeParquetTable({
      schema: v1Schema,
      rows: [{ record_id: 'legacy_1', data_json: '{"name":"Old Co"}' }],
      codec: 'UNCOMPRESSED',
    });
    const decoded = readParquetTable(written.bytes);
    expect(decoded.metadata.schema).toEqual(v1Schema);
    expect(decoded.rows).toEqual([{ record_id: 'legacy_1', data_json: '{"name":"Old Co"}' }]);
    expect(decoded.rows[0].new_optional_column).toBeUndefined();
  });

  it('rejects null in non-nullable column and rejects corrupt/truncated buffers loudly', () => {
    expect(() =>
      writeParquetTable({
        schema: [{ name: 'id', type: 'UTF8', nullable: false }],
        rows: [{ id: null }],
        codec: 'UNCOMPRESSED',
      })
    ).toThrow(/Non-nullable/);

    expect(() => readParquetTable(Buffer.from('NOT_A_PARQUET_FILE'))).toThrow(/PAR1/);

    const valid = writeParquetTable({
      schema: [{ name: 'id', type: 'UTF8', nullable: true }],
      rows: [{ id: 'a' }, { id: null }, { id: 'b' }],
      codec: 'UNCOMPRESSED',
    });
    const corrupted = Buffer.from(valid.bytes);
    // Flip bytes inside the data page header/payload
    corrupted[10] = 0xff;
    corrupted[11] = 0xff;
    expect(() => readParquetTable(corrupted)).toThrow(/Corrupt Parquet|Unsupported Thrift|Unexpected EOF/);
  });
});
