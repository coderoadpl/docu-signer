import { z } from 'zod';

const ids = z.array(z.object({ id: z.uuid() }));
const result = z.union([ids, z.object({ rows: ids })]);

export const returnedIds = (value: unknown) => {
  const parsed = result.parse(value);
  return Array.isArray(parsed) ? parsed : parsed.rows;
};
