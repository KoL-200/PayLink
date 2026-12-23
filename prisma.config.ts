import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';


export default defineConfig({
    schema: 'src/prisma/schema.prisma',
    migrations: { path: 'prisma/migrations' },
    datasource: {
        url: env(process.env.NODE_ENV === 'test' ? 'TEST_DATABASE_URL' : 'DATABASE_URL'),
    },
});