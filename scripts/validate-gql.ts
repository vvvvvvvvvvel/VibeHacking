/* eslint-disable no-console */
import { readFile } from "fs/promises";
import { resolve } from "path";

import { buildClientSchema, NoDeprecatedCustomRule, parse, validate } from "graphql";

import * as documents from "../packages/backend/src/graphql";

const main = async () => {
    const schemaPath = resolve(process.cwd(), "gql.txt");
    const introspection = JSON.parse(await readFile(schemaPath, "utf8")) as {
        data?: unknown;
        errors?: unknown[];
    };

    if (introspection.errors !== undefined && introspection.errors.length > 0) {
        throw new Error(`gql.txt contains ${introspection.errors.length} GraphQL error(s)`);
    }
    if (introspection.data === undefined) {
        throw new Error("gql.txt does not contain introspection data");
    }

    const schema = buildClientSchema(introspection.data as Parameters<typeof buildClientSchema>[0]);
    const failures: string[] = [];
    const deprecations = new Set<string>();
    let validated = 0;

    for (const [name, value] of Object.entries(documents)) {
        if (typeof value !== "string" || !/^\s*(query|mutation|subscription)\b/.test(value)) {
            continue;
        }
        validated += 1;
        try {
            const document = parse(value);
            const errors = validate(schema, document);
            for (const error of errors) failures.push(`${name}: ${error.message}`);
            if (errors.length === 0) {
                for (const warning of validate(schema, document, [NoDeprecatedCustomRule])) {
                    deprecations.add(`${name}: ${warning.message}`);
                }
            }
        } catch (error) {
            failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    if (deprecations.size > 0) {
        console.warn("Deprecated GraphQL usage:\n" + Array.from(deprecations).join("\n"));
    }

    if (failures.length > 0) {
        throw new Error(
            `GraphQL validation failed:\n${failures.map((item) => `- ${item}`).join("\n")}`,
        );
    }

    console.log(`Validated ${validated} GraphQL documents against gql.txt`);
};

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
