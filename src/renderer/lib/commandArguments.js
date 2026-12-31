import { commandInvocationValueErrors, robotParameterValueError, robotSchemaValueError } from "../../core/robotCommands";

// Shared validation accepts any finite number; the SGL encoder also needs it to fit float32.
function sglOverflowPath(value, schema, location) {
  if (value == null) return null;
  if (schema.kind === 'number') return schema.valueType === 'SGL' && !Number.isFinite(Math.fround(value)) ? location : null;
  if (schema.kind === 'optional') return sglOverflowPath(value, schema.element, location);
  if (schema.kind === 'array') return value.map((item, index) => sglOverflowPath(item, schema.element, location + '[' + index + ']')).find(Boolean) || null;
  if (schema.kind === 'map') return Object.entries(value).map(([key, item]) => sglOverflowPath(item, schema.value, location + '.' + key)).find(Boolean) || null;
  if (schema.kind === 'object') return (schema.fields || []).map((field) => sglOverflowPath(value[field.name], field.schema, location + '.' + field.name)).find(Boolean) || null;
  return null;
}

export function schemaValueError(value, schema, location) {
  const error = robotSchemaValueError(value, schema, location);
  if (error) return error + '.';
  const overflow = sglOverflowPath(value, schema, location);
  return overflow ? overflow + ' must fit the SGL range.' : '';
}

export function parameterValueError(value, parameter) {
  const schemaError = schemaValueError(value, parameter.schema, parameter.label || parameter.name);
  if (schemaError) return schemaError;
  const limitError = robotParameterValueError(value, parameter);
  return limitError ? limitError + '.' : '';
}

/**
 * Whether saved arguments no longer fit their command. As in export, a missing argument uses the default read from the
 * command's VI, and is a mismatch only without one.
 */
export function commandArgumentsMismatch(invocation, command) {
  if (!command?.parameters) return false;
  const saved = invocation.arguments || {}, defaults = command.labviewConnector?.defaults || {};
  const parameters = command.parameters.filter((parameter) => parameter.role === 'argument');
  const filled = Object.fromEntries(parameters.filter((parameter) => Object.hasOwn(parameter, 'defaultValue') && Object.hasOwn(defaults, parameter.name))
    .map((parameter) => [parameter.name, parameter.defaultValue]));
  const values = { ...filled, ...saved };
  return commandInvocationValueErrors({ ...invocation, arguments: values }, command).length > 0
    || parameters.some((parameter) => sglOverflowPath(values[parameter.name], parameter.schema, parameter.name));
}
