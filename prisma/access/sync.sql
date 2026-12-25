-- D-048D. Application has no direct change-feed writes or raw binding access.
GRANT SELECT (tenant_id,id,actor_id,installation_id,client_key,binding_hash,request_hash,created_at,expires_at,revoked_at),
      INSERT (tenant_id,actor_id,installation_id,client_key,binding_hash,request_hash)
      ON sync_installations TO kf_application;
GRANT SELECT (tenant_id,revision,retained_floor) ON sync_heads TO kf_application;
GRANT SELECT (tenant_id,revision,kind,party_id,version,removed) ON sync_party_changes TO kf_application;
