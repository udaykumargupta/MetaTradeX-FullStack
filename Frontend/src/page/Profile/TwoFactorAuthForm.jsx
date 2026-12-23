import { useState } from "react";
import { useForm } from "react-hook-form";
import { useDispatch, useSelector } from "react-redux";
import { useLocation, useNavigate } from "react-router-dom";
import { verifyOtp } from "@/State/Auth/Action";
import AuthShell from "@/page/Auth/AuthShell";
import { AuthInput, FormNote, SubmitButton } from "@/page/Auth/AuthField";

// The second log-in step when two-factor authentication is on: the code emailed for this session.

const TwoFactorAuthForm = () => {
  const { sessionId, loading, error } = useSelector((s) => s.auth);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const next = useLocation().state?.from; // the page that asked for the log-in
  const [tried, setTried] = useState(false); // a failure shows only for this form's own attempt
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ defaultValues: { otp: "" } });

  const onSubmit = ({ otp }) => {
    setTried(true);
    dispatch(verifyOtp({ otp, id: sessionId, navigate, next }));
  };

  return (
    <AuthShell>
      <h1 className="text-[24px] font-semibold">Two-factor authentication</h1>
      <p className="mt-2 mb-8 text-[14px] text-[#71757a]">Enter the 6-digit code we sent to your email to continue.</p>
      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
        <AuthInput
          label="Verification code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="6-digit code"
          error={errors.otp?.message}
          {...register("otp", { required: "Enter the code from your email" })}
        />
        <FormNote error>{tried && !loading && error ? "That code didn't work. Check it and try again." : null}</FormNote>
        <SubmitButton loading={loading && tried}>Verify</SubmitButton>
        <button type="button" onClick={() => navigate("/signin")} className="text-[13px] text-[#dc2626] hover:underline">
          Back to log in
        </button>
      </form>
    </AuthShell>
  );
};

export default TwoFactorAuthForm;
