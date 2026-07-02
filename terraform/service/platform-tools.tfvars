# platform-tools account (587325730642), production workspace.
# ssm_arn_template is reserved for wiring per-parameter ARNs into the task's
# `secrets` once real secrets land; it is NOT referenced by main.tf yet.
# ssm_wildcard_arn backs the execution-role SSM read policy in main.tf today.
ssm_arn_template = "arn:aws:ssm:eu-west-1:587325730642:parameter/Production/knowledge-service/%s"
ssm_wildcard_arn = "arn:aws:ssm:eu-west-1:587325730642:parameter/Production/knowledge-service/*"

# Shared Kry MS Entra tenant.
entra_tenant_id = "26ddff0b-4d67-4bd3-900d-076874213873"

# TODO(operator): app registration client ID for the knowledge-service Entra
# app. Created out-of-band alongside the entra-client-secret SSM parameter;
# replace this placeholder with the real client ID before `apply`.
entra_client_id = "REPLACE_WITH_KNOWLEDGE_SERVICE_ENTRA_CLIENT_ID"

entra_client_secret_ssm_path = "/Production/knowledge-service/entra-client-secret"
