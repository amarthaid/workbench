import { registry } from "../../plugins/registry";
import { isInternalIntegration } from "../../plugins/internal-names";
import { listAttributeDefs } from "../../identity/attributes";
import { validateActions, type ValidateDeps, type ValidateResult } from "./validate";

/** Validation dependencies from the live registry and the declared identity attributes. */
export async function validationDeps(): Promise<ValidateDeps> {
  const defs = await listAttributeDefs();
  return {
    getTool: (name) => registry.getTool(name),
    isInternalIntegration,
    attributes: new Map(defs.map((d) => [d.key, { type: d.type }])),
  };
}

/** validateActions with the live registry and attributes. */
export async function validateSpaceActions(input: unknown): Promise<ValidateResult> {
  return validateActions(input, await validationDeps());
}
