# Landfinder — Backend

Business logic services, TypeScript types, and PostgreSQL database schema for the Landfinder platform.

## Structure

```
├── src/              # Fastify API server
│   ├── routes/       # API route handlers
│   ├── middleware/   # Auth, rate limiting
│   └── db/           # Prisma client
├── database/         # PostgreSQL schema
├── services/         # Business logic services (TypeScript)
└── types/            # Shared TypeScript type definitions
```

## Stack
- Fastify (API server)
- Supabase + PostgreSQL (database)
- Prisma (ORM)
- Termii (OTP/SMS)
- TypeScript (runtime)

## Services
Auth, OTP, Property, Deal, Escrow, Payment, Chat, Calls, Fraud Detection,
Beta User Management, Feature Flags, Observability, Admin Security, Audit Logging.

## Database
See `database/schema.sql` for the full PostgreSQL schema.
