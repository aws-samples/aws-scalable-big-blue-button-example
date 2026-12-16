-- PostgreSQL on a BigBlueButton slot host, written by this project (BIG plan addendum 2.2, P8).
-- The postgres image runs this once, when its data directory is new. GraphQL (Hasura) and akka-apps expect these
-- two databases; bbb-graphql-server recreates bbb_graphql at its own start, and the shared notes server makes its own.
CREATE DATABASE bbb_graphql;
CREATE DATABASE hasura_app;
