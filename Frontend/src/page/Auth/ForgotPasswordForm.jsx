import { useState } from "react";
import { useForm } from "react-hook-form";
import axios from "axios";
import { useNavigate } from "react-router-dom";
import { API_BASE_URL } from "@/config/api";
import AuthShell from "./AuthShell";
import { AuthInput, FormNote, SubmitButton } from "./AuthField";

// Step 1 of a password reset: email a one-time code, then go on to /reset-password.

const ForgotPasswordForm = () => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const navigate = useNavigate();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm({ defaultValues: { email: "" } });

  const onSubmit = async ({ email }) => {
    setLoading(true);
    setError(null);
    try {
      await axios.post(`${API_BASE_URL}/auth/password/send-otp`, { sendTo: email, verificationType: "EMAIL" });
      navigate("/reset-password");
    } catch (err) {
      setError(err.response?.data?.message || "Couldn't send the code. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell>
      <h1 className="text-[24px] font-semibold">Reset password</h1>
      <p className="mt-2 mb-8 text-[14px] text-[#71757a]">Enter your account email and we&apos;ll send you a code to reset it.</p>
      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5" noValidate>
        <AuthInput
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          error={errors.email?.message}
          {...register("email", { required: "Enter your email" })}
        />
        <FormNote error>{error}</FormNote>
        <SubmitButton loading={loading}>Send code</SubmitButton>
        <button type="button" onClick={() => navigate("/signin")} className="text-[13px] text-[#f7a600] hover:underline">
          Back to log in
        </button>
      </form>
    </AuthShell>
  );
};

export default ForgotPasswordForm;
