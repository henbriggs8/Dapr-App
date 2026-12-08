import { useState, useEffect, useCallback } from "react";
import { useLocation } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { marketingHome } from "@/components/pro-website-frame";
import { Icon } from "@/components/ui/icon";
import {
  ArrowRight, ArrowLeft, CheckCircle2,
  Loader2, ChevronRight, AlertCircle,
} from "lucide-react";

// ── Types ────────────────────────────────────────────────────────────────────

interface ApplicationData {
  // Step 1
  fullName: string;
  phoneNumber: string;
  email: string;
  city: string;
  zipCode: string;
  // Step 2
  experienceLevel: string;
  yearsDetailing: number | "";
  vehicleType: string;
  vehicleDescription: string;
  // Step 3
  availableWeekdays: boolean;
  availableWeekends: boolean;
  maxTravelRadius: number;
  notes: string;
  // Review
  privacyAccepted: boolean;
  termsAccepted: boolean;
  contactConsent: boolean;
}

const EMPTY: ApplicationData = {
  fullName: "", phoneNumber: "", email: "", city: "", zipCode: "",
  experienceLevel: "", yearsDetailing: "", vehicleType: "", vehicleDescription: "",
  availableWeekdays: false, availableWeekends: false, maxTravelRadius: 15, notes: "",
  privacyAccepted: false, termsAccepted: false, contactConsent: false,
};

const STORAGE_KEY = "dapr_pro_apply_draft";

const EXPERIENCE_OPTIONS = [
  { value: "newToDetailing", label: "New to detailing" },
  { value: "someExperience", label: "Some experience" },
  { value: "experienced", label: "Experienced" },
  { value: "professional", label: "Professional detailer" },
];

const VEHICLE_TYPES = ["Car", "SUV", "Truck", "Van"];

const STEPS = ["Your info", "Experience", "Availability", "Review"];

// ── Helpers ───────────────────────────────────────────────────────────────────

function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return raw;
}

function isValidZip(z: string) { return /^\d{5}$/.test(z); }
function isValidEmail(e: string) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }

// ── Field components ──────────────────────────────────────────────────────────

function Field({ label, error, children, hint, control }: {
  label: string; error?: string; children: React.ReactNode; hint?: string; control?: string;
}) {
  const help = <>{hint && !error && <p className="pw-hint">{hint}</p>}
    {error && <p className="pw-error" role="alert">{error}</p>}</>;
  return control ? (
    <div className="pw-field"><label htmlFor={control}>{label}</label>{children}{help}</div>
  ) : (
    <fieldset className="pw-field"><legend>{label}</legend>{children}{help}</fieldset>
  );
}

function Input({ error, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { error?: string }) {
  return <input className="pw-control" aria-invalid={error ? true : undefined} {...props} />;
}

// ── Step components ───────────────────────────────────────────────────────────

function StepYourInfo({ data, onChange, errors }: { data: ApplicationData; onChange: (d: Partial<ApplicationData>) => void; errors: Record<string, string> }) {
  return (
    <div className="space-y-5">
      <Field control="fullName" label="Full name" error={errors.fullName}>
        <Input id="fullName"
          value={data.fullName}
          onChange={e => onChange({ fullName: e.target.value })}
          placeholder="Full name" autoComplete="name"
          error={errors.fullName}
        />
      </Field>
      <Field control="phoneNumber" label="Phone number" error={errors.phoneNumber}>
        <Input id="phoneNumber"
          type="tel"
          value={data.phoneNumber}
          onChange={e => onChange({ phoneNumber: e.target.value })}
          placeholder="(555) 000-0000" autoComplete="tel"
          error={errors.phoneNumber}
        />
      </Field>
      <Field control="email" label="Email address" error={errors.email}>
        <Input id="email"
          type="email"
          value={data.email}
          onChange={e => onChange({ email: e.target.value })}
          placeholder="you@example.com" autoComplete="email"
          error={errors.email}
        />
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field control="city" label="City" error={errors.city}>
          <Input id="city"
            value={data.city}
            onChange={e => onChange({ city: e.target.value })}
            placeholder="Your city" autoComplete="address-level2"
            error={errors.city}
          />
        </Field>
        <Field control="zipCode" label="ZIP code" error={errors.zipCode}>
          <Input id="zipCode"
            value={data.zipCode}
            onChange={e => onChange({ zipCode: e.target.value })}
            placeholder="5 digits" autoComplete="postal-code" inputMode="numeric"
            maxLength={5}
            error={errors.zipCode}
          />
        </Field>
      </div>
    </div>
  );
}

function StepExperience({ data, onChange, errors }: { data: ApplicationData; onChange: (d: Partial<ApplicationData>) => void; errors: Record<string, string> }) {
  return (
    <div className="space-y-6">
      <Field label="Experience level" error={errors.experienceLevel}>
        <div className="grid grid-cols-2 gap-3 mt-1">
          {EXPERIENCE_OPTIONS.map(opt => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={data.experienceLevel === opt.value}
              onClick={() => onChange({ experienceLevel: opt.value })}
              className="pw-choice"
            >
              {opt.label}
            </button>
          ))}
        </div>

      </Field>

      <Field control="yearsDetailing" label="Years detailing" error={errors.yearsDetailing} hint="Enter 0 if you're just getting started">
        <Input id="yearsDetailing"
          type="number"
          min={0}
          max={40}
          value={data.yearsDetailing}
          onChange={e => onChange({ yearsDetailing: e.target.value === "" ? "" : Math.min(40, Math.max(0, parseInt(e.target.value) || 0)) })}
          placeholder="0"
          error={errors.yearsDetailing}
        />
      </Field>

      <Field label="Your vehicle type" error={errors.vehicleType}>
        <div className="flex flex-wrap gap-2 mt-1">
          {VEHICLE_TYPES.map(vt => (
            <button
              key={vt}
              type="button"
              aria-pressed={data.vehicleType === vt}
              onClick={() => onChange({ vehicleType: vt })}
              className="pw-choice"
            >
              {vt}
            </button>
          ))}
        </div>

      </Field>

      <Field control="vehicleDescription" label="Vehicle description" error={errors.vehicleDescription} hint='e.g. "2022 Ford Explorer"'>
        <Input id="vehicleDescription"
          value={data.vehicleDescription}
          onChange={e => onChange({ vehicleDescription: e.target.value })}
          placeholder="2022 Ford Explorer"
          error={errors.vehicleDescription}
        />
      </Field>
    </div>
  );
}

function StepAvailability({ data, onChange, errors }: { data: ApplicationData; onChange: (d: Partial<ApplicationData>) => void; errors: Record<string, string> }) {
  const radiusOptions = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50];

  return (
    <div className="space-y-6">
      <Field label="When are you available?" error={errors.availability}>
        <div className="grid grid-cols-2 gap-3 mt-1">
          {[
            { key: "availableWeekdays", label: "Weekdays", sub: "Mon – Fri" },
            { key: "availableWeekends", label: "Weekends", sub: "Sat – Sun" },
          ].map(opt => (
            <button
              key={opt.key}
              type="button"
              aria-pressed={Boolean(data[opt.key as keyof ApplicationData])}
              onClick={() => onChange({ [opt.key]: !data[opt.key as keyof ApplicationData] } as any)}
              className="pw-choice"
            >
              <span className="block font-semibold">{opt.label}</span>
              <span className="text-xs text-gray-400">{opt.sub}</span>
            </button>
          ))}
        </div>

      </Field>

      <Field label={`Travel radius: ${data.maxTravelRadius} miles`}>
        <div className="flex flex-wrap gap-2 mt-1">
          {radiusOptions.map(r => (
            <button
              key={r}
              type="button"
              aria-pressed={data.maxTravelRadius === r}
              onClick={() => onChange({ maxTravelRadius: r })}
              className="pw-choice"
            >
              {r}
            </button>
          ))}
        </div>
      </Field>

      <Field control="notes" label="Additional notes" hint="You do not need to self-certify a detailed equipment list. Dapr will review your vehicle information during approval.">
        <textarea id="notes"
          value={data.notes}
          onChange={e => {
            if (e.target.value.length <= 1000) onChange({ notes: e.target.value });
          }}
          placeholder="Anything else you'd like us to know…"
          rows={4}
          className="pw-control"
        />
        <p className="text-xs text-gray-400 mt-1 text-right">{data.notes.length}/1,000</p>
      </Field>
    </div>
  );
}

function ReviewRow({ label, value, onEdit }: { label: string; value: React.ReactNode; onEdit: () => void }) {
  return (
    <div className="flex items-start justify-between py-3 border-b border-gray-100 last:border-0">
      <div>
        <p className="pw-hint">{label}</p>
        <p className="text-sm text-gray-900">{value}</p>
      </div>
      <button onClick={onEdit} className="pw-text-link">Edit</button>
    </div>
  );
}

function StepReview({ data, onEdit, onChange, errors }: {
  data: ApplicationData;
  onEdit: (step: number) => void;
  onChange: (d: Partial<ApplicationData>) => void;
  errors: Record<string, string>;
}) {
  const expLabel = EXPERIENCE_OPTIONS.find(o => o.value === data.experienceLevel)?.label || data.experienceLevel;
  const avail = [data.availableWeekdays && "Weekdays", data.availableWeekends && "Weekends"].filter(Boolean).join(", ");

  return (
    <div className="space-y-6">
      {/* Summary sections */}
      <div className="pw-review">
        <ReviewRow label="Your information" onEdit={() => onEdit(1)} value={
          <span>{data.fullName} · {data.email} · {data.city}, {data.zipCode}</span>
        } />
        <ReviewRow label="Experience & vehicle" onEdit={() => onEdit(2)} value={
          <span>{expLabel} · {data.yearsDetailing} yr{data.yearsDetailing === 1 ? "" : "s"} · {data.vehicleType} ({data.vehicleDescription})</span>
        } />
        <ReviewRow label="Availability & radius" onEdit={() => onEdit(3)} value={
          <span>{avail} · {data.maxTravelRadius} mi radius</span>
        } />
      </div>

      {/* Legal agreements */}
      <div className="space-y-4 pt-2">
        <p className="pw-section-label">Agreements</p>

        {[
          {
            key: "privacyAccepted",
            text: (
              <>I have read and agree to the{" "}
                <a href="/privacy?from=pro" target="_blank" rel="noopener" className="underline">Privacy Policy</a>.
              </>
            ),
          },
          {
            key: "termsAccepted",
            text: (
              <>I have read and agree to the{" "}
                <a href="/terms?from=pro" target="_blank" rel="noopener" className="underline">Dapr Provider Applicant Terms</a>.
              </>
            ),
          },
          {
            key: "contactConsent",
            text: "I consent to Dapr contacting me via phone, email, or text regarding my application.",
          },
        ].map(({ key, text }) => (
          <label key={key} className="flex items-start gap-3 cursor-pointer group">
            <input type="checkbox" className="pw-agreement" checked={Boolean(data[key as keyof ApplicationData])}
              onChange={event => onChange({ [key]: event.target.checked })} />
            <span className="text-sm text-gray-700 leading-relaxed">{text}</span>
          </label>
        ))}

        {errors.agreements && (
          <p className="text-xs text-red-500 flex items-center gap-1">
            <Icon icon={AlertCircle} size="xs" /> {errors.agreements}
          </p>
        )}
      </div>
    </div>
  );
}

// ── Progress bar ─────────────────────────────────────────────────────────────

function StepIndicator({ current }: { current: number }) {
  return <ol className="pw-progress" aria-label="Application progress">
    {STEPS.map((label, index) => <li key={label} aria-current={current === index + 1 ? "step" : undefined}>
      <span>{index + 1}.</span> {label}
    </li>)}
  </ol>;
}

function Confirmation({ appId }: { appId: number }) {
  return <section className="pw-message">
    <h1>Application received</h1>
    <p>Our team will review your information and contact you about verification and next steps.</p>
    <p className="pw-hint">Application reference #{appId}</p>
    <div className="pw-actions">
      <a href="/providers/apply/status" className="pw-primary">View application status <Icon icon={ChevronRight} size="sm" /></a>
      <a href={marketingHome} className="pw-text-link">Back to Dapr</a>
    </div>
  </section>;
}

// ── Validation ────────────────────────────────────────────────────────────────

function validateStep(step: number, data: ApplicationData): Record<string, string> {
  const errs: Record<string, string> = {};
  if (step === 1) {
    if (!data.fullName.trim()) errs.fullName = "Full name is required";
    if (!data.phoneNumber.trim()) errs.phoneNumber = "Phone number is required";
    if (!data.email.trim()) errs.email = "Email is required";
    else if (!isValidEmail(data.email)) errs.email = "Enter a valid email address";
    if (!data.city.trim()) errs.city = "City is required";
    if (!data.zipCode.trim()) errs.zipCode = "ZIP code is required";
    else if (!isValidZip(data.zipCode)) errs.zipCode = "Enter a valid 5-digit ZIP code";
  }
  if (step === 2) {
    if (!data.experienceLevel) errs.experienceLevel = "Select your experience level";
    if (data.yearsDetailing === "") errs.yearsDetailing = "Enter years of experience (0 is fine)";
    if (!data.vehicleType) errs.vehicleType = "Select your vehicle type";
    if (!data.vehicleDescription.trim()) errs.vehicleDescription = "Describe your vehicle";
  }
  if (step === 3) {
    if (!data.availableWeekdays && !data.availableWeekends) {
      errs.availability = "Select at least one availability option";
    }
  }
  if (step === 4) {
    if (!data.privacyAccepted || !data.termsAccepted || !data.contactConsent) {
      errs.agreements = "All agreements must be accepted before submitting";
    }
  }
  return errs;
}

// ── Main component ────────────────────────────────────────────────────────────

export default function ProviderApply() {
  const [, setLocation] = useLocation();
  const { user, isLoading: authLoading } = useAuth();
  const queryClient = useQueryClient();

  const [step, setStep] = useState(1);
  const [data, setData] = useState<ApplicationData>(() => {
    try {
      const saved = sessionStorage.getItem(STORAGE_KEY);
      return saved ? { ...EMPTY, ...JSON.parse(saved) } : EMPTY;
    } catch { return EMPTY; }
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [applicationId, setApplicationId] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Persist draft to sessionStorage on every data change
  useEffect(() => {
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data)); } catch {}
  }, [data]);

  // Pre-fill email from user account if available
  useEffect(() => {
    if (user?.email && !data.email) setData(d => ({ ...d, email: user.email! }));
    if (user?.name && !data.fullName) setData(d => ({ ...d, fullName: user.name! }));
  }, [user]);

  // Check if user already has an application
  const { data: existingApp, isLoading: appLoading } = useQuery({
    queryKey: ["/api/provider-applications/me"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/provider-applications/me");
      return res.json();
    },
    enabled: !!user,
    retry: false,
  });

  // Redirect to status page if already submitted/beyond draft
  useEffect(() => {
    if (existingApp?.exists && existingApp.applicationStatus !== "draft") {
      setLocation("/providers/apply/status");
    }
    // Resume draft: load saved data into form
    if (existingApp?.exists && existingApp.applicationStatus === "draft") {
      setApplicationId(existingApp.id);
    }
  }, [existingApp]);

  const handleChange = useCallback((updates: Partial<ApplicationData>) => {
    setData(d => ({ ...d, ...updates }));
    setErrors(e => {
      const next = { ...e };
      Object.keys(updates).forEach(k => delete next[k]);
      return next;
    });
  }, []);

  // Create or return draft application on the backend
  const createDraftMutation = useMutation({
    mutationFn: async (formData: ApplicationData) => {
      const res = await apiRequest("POST", "/api/provider-applications", {
        fullName: formData.fullName,
        phoneNumber: normalizePhone(formData.phoneNumber),
        email: formData.email.trim().toLowerCase(),
        city: formData.city,
        zipCode: formData.zipCode,
      });
      if (!res.ok) {
        const body = await res.json();
        throw new Error(body.error || "Failed to create application");
      }
      return res.json();
    },
  });

  // Save draft updates
  const saveDraftMutation = useMutation({
    mutationFn: async ({ id, updates }: { id: number; updates: any }) => {
      const res = await apiRequest("PATCH", `/api/provider-applications/${id}`, updates);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to save draft");
      }
      return res.json();
    },
  });

  // Submit application
  const submitMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/provider-applications/${id}/submit`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to submit application");
      }
      return res.json();
    },
    onSuccess: () => {
      sessionStorage.removeItem(STORAGE_KEY);
      queryClient.invalidateQueries({ queryKey: ["/api/provider-applications/me"] });
      setSubmitted(true);
    },
    onError: (err: Error) => {
      setSubmitError(err.message);
    },
  });

  const goNext = async () => {
    const errs = validateStep(step, data);
    if (Object.keys(errs).length > 0) { setErrors(errs); return; }
    setErrors({});

    if (!user) {
      // Persist data to sessionStorage and send to auth
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...data, _returnStep: step })); } catch {}
      setLocation("/auth?redirect=/providers/apply");
      return;
    }

    // Step 1 completion: ensure draft exists in DB
    if (step === 1) {
      try {
        let id = applicationId;
        if (!id) {
          const result = await createDraftMutation.mutateAsync(data);
          id = result.application.id;
          setApplicationId(id);
        } else {
          await saveDraftMutation.mutateAsync({
            id,
            updates: {
              fullName: data.fullName,
              phoneNumber: normalizePhone(data.phoneNumber),
              email: data.email.trim().toLowerCase(),
              city: data.city,
              zipCode: data.zipCode,
            },
          });
        }
      } catch (err: any) {
        if (err.message?.includes("DUPLICATE")) {
          setErrors({ email: err.message });
        } else {
          setErrors({ fullName: err.message || "Could not save your application. Please try again." });
        }
        return;
      }
    }

    // Step 2 & 3: save progress
    if ((step === 2 || step === 3) && applicationId) {
      const stepUpdates = step === 2
        ? { experienceLevel: data.experienceLevel, yearsDetailing: Number(data.yearsDetailing), vehicleType: data.vehicleType, vehicleDescription: data.vehicleDescription }
        : { availableWeekdays: data.availableWeekdays, availableWeekends: data.availableWeekends, maxTravelRadius: data.maxTravelRadius, notes: data.notes };
      try {
        await saveDraftMutation.mutateAsync({ id: applicationId, updates: stepUpdates });
      } catch {}
    }

    setStep(s => s + 1);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const goBack = () => { setStep(s => Math.max(1, s - 1)); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const goToStep = (n: number) => { setStep(n); window.scrollTo({ top: 0, behavior: "smooth" }); };

  const handleSubmit = async () => {
    const errs = validateStep(4, data);
    if (Object.keys(errs).length > 0) { setErrors(errs); return; }
    setSubmitError(null);

    if (!applicationId) return;

    const now = new Date().toISOString();
    // Save legal agreements to draft first
    try {
      await saveDraftMutation.mutateAsync({
        id: applicationId,
        updates: {
          privacyPolicyVersion: "1.0",
          privacyAcceptedAt: now,
          applicantTermsVersion: "1.0",
          applicantTermsAcceptedAt: now,
          contactConsentAt: now,
        },
      });
    } catch {}

    submitMutation.mutate(applicationId);
  };

  const isSaving = createDraftMutation.isPending || saveDraftMutation.isPending;

  // ── Render ──────────────────────────────────────────────────────────────────

  if (authLoading || (user && appLoading)) {
    return <p className="pw-state" role="status">Loading your application…</p>;
  }

  if (submitted && applicationId) return <Confirmation appId={applicationId} />;

  return (
    <div className="pw-flow">
      <div className="pw-flow-intro">
        <h1>Apply to become a Dapr Pro.</h1>
        <p>Tell us about your experience, your vehicle, and where you can work.</p>
        <StepIndicator current={step} />
      </div>
      <section className="pw-form" aria-labelledby="pro-step-title">
        <h2 id="pro-step-title" aria-live="polite">
          {step === 1 && "Your information"}
          {step === 2 && "Experience and vehicle"}
          {step === 3 && "Availability"}
          {step === 4 && "Review and submit"}
        </h2>
        {/* Step content */}
        {step === 1 && <StepYourInfo data={data} onChange={handleChange} errors={errors} />}
        {step === 2 && <StepExperience data={data} onChange={handleChange} errors={errors} />}
        {step === 3 && <StepAvailability data={data} onChange={handleChange} errors={errors} />}
        {step === 4 && <StepReview data={data} onEdit={goToStep} onChange={handleChange} errors={errors} />}

        {/* Auth nudge (unauthenticated users) */}
        {!user && step === 1 && (
          <div className="pw-note">
            You'll be asked to sign in before your application is saved.
          </div>
        )}

        {/* Submit error */}
        {submitError && (
          <div role="alert" className="pw-error">
            <Icon icon={AlertCircle} size="sm" />
            {submitError}
          </div>
        )}

        {/* Navigation */}
        <div className="pw-form-actions">
          {step > 1 && (
            <button
              onClick={goBack}
              disabled={isSaving}
              className="pw-text-link"
            >
              <Icon icon={ArrowLeft} size="sm" /> Back
            </button>
          )}

          {step < 4 ? (
            <button
              onClick={goNext}
              disabled={isSaving}
              className="pw-primary"
            >
              {isSaving ? <Icon icon={Loader2} size="sm" className="animate-spin" /> : null}
              Continue
              {!isSaving && <Icon icon={ArrowRight} size="sm" />}
            </button>
          ) : (
            <button
              onClick={handleSubmit}
              disabled={submitMutation.isPending || isSaving}
              className="pw-primary"
            >
              {submitMutation.isPending ? <Icon icon={Loader2} size="sm" className="animate-spin" /> : null}
              Submit application
              {!submitMutation.isPending && <Icon icon={CheckCircle2} size="sm" />}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
