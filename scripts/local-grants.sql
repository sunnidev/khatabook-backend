-- Minimum local grants for readiness and scoped reads. Run as kf_migrator after explicit deploy.
GRANT SELECT ON public.tenants, public.parties TO kf_application;
