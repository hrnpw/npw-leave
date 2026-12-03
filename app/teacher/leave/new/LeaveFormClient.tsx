'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { ArrowLeft, ArrowRight, Check, AlertTriangle, CalendarClock, Cross } from 'lucide-react';
import { toast } from 'sonner';
import { formatDateForAPI } from '@/lib/dateFormat';
import type { LeaveType, HalfDayPeriod } from '@/types/leave';
import { LEAVE_TYPE_LABELS } from '@/types/leave';
import { SessionWarning } from '@/components/SessionWarning';
import LeaveTypeStep from './steps/LeaveTypeStep';
import DateRangeStep from './steps/DateRangeStep';
import DetailsStep from './steps/DetailsStep';
import SignatureStep from './steps/SignatureStep';
import { SubmitNoticeDialog } from '@/components/SubmitNoticeDialog';

interface LeaveFormClientProps {
  teacher: {
    id: string;
    teacherCode: string;
    firstName: string;
    lastName: string;
    createdAt: number;
  };
}

export interface LeaveFormData {
  type: LeaveType | null;
  customTypeName: string;
  startDate: Date | null;
  endDate: Date | null;
  isHalfDay: boolean;
  halfDayPeriod: HalfDayPeriod | null;
  reason: string;
  contactAddress: string;
  contactPhone?: string;
  teacherSignature: boolean;
  signatureDataUrl: string | null;
  files: File[];
}

const STORAGE_KEY = 'teacher_leave_draft';
// Restrict this page's choices only; HR and existing leave records retain all types.
const TEACHER_LEAVE_TYPES: LeaveType[] = ['sick', 'personal'];

export default function LeaveFormClient({ teacher }: LeaveFormClientProps) {
  const router = useRouter();
  const [currentStep, setCurrentStep] = useState(1);
  const [direction, setDirection] = useState(1);
  const [hasOverlap, setHasOverlap] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [requireSignature, setRequireSignature] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);

  const [formData, setFormData] = useState<LeaveFormData>({
    type: null,
    customTypeName: '',
    startDate: null,
    endDate: null,
    isHalfDay: false,
    halfDayPeriod: null,
    reason: '',
    contactAddress: '',
    contactPhone: '',
    teacherSignature: false,
    signatureDataUrl: null,
    files: [],
  });

  // Load settings on mount
  useEffect(() => {
    loadSettings();
  }, []);

  const loadSettings = async () => {
    try {
      const res = await fetch('/api/teacher/settings/signature-required');
      if (res.ok) {
        const data = await res.json();
        setRequireSignature(data.requireTeacherSignature || false);
      }
    } catch (error) {
      console.error('Failed to load settings:', error);
    }
  };

  // Auto-save disabled per user request.
  // The draft is still written in one specific case: the session expired while
  // the form was open, so we have to send the user to /verify. Without this they
  // would lose everything they typed. Files are dropped (not serialisable).
  const saveDraft = () => {
    try {
      const { files, ...serialisable } = formData;
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        ...serialisable,
        startDate: formData.startDate?.toISOString() ?? null,
        endDate: formData.endDate?.toISOString() ?? null,
        currentStep,
      }));
    } catch (error) {
      // Quota exceeded (the signature PNG is the usual culprit) - retry without it
      console.error('Failed to save draft:', error);
      try {
        const { files, signatureDataUrl, ...rest } = formData;
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          ...rest,
          signatureDataUrl: null,
          startDate: formData.startDate?.toISOString() ?? null,
          endDate: formData.endDate?.toISOString() ?? null,
          currentStep,
        }));
      } catch {
        // Give up - the redirect matters more than the draft
      }
    }
  };

  // Restore a draft left behind by a session timeout
  useEffect(() => {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;

    try {
      const draft = JSON.parse(raw);
      const isAvailableType = TEACHER_LEAVE_TYPES.includes(draft.type);
      setFormData(prev => ({
        ...prev,
        ...draft,
        type: isAvailableType ? draft.type : null,
        customTypeName: '',
        startDate: draft.startDate ? new Date(draft.startDate) : null,
        endDate: draft.endDate ? new Date(draft.endDate) : null,
        files: [],
      }));
      if (!isAvailableType) {
        setCurrentStep(1);
      } else if (draft.currentStep) {
        setCurrentStep(draft.currentStep);
      }
      localStorage.removeItem(STORAGE_KEY);
      toast.info('กู้คืนข้อมูลที่กรอกไว้ก่อนหน้าแล้ว');
    } catch {
      localStorage.removeItem(STORAGE_KEY);
    }
  }, []);

  const handleSessionExpired = () => {
    saveDraft();
    toast.error('เซสชันหมดอายุ', {
      description: 'กรุณายืนยันตัวตนอีกครั้ง ข้อมูลที่กรอกไว้ถูกเก็บให้แล้ว',
      duration: 6000,
    });
    router.push(`/verify?returnUrl=${encodeURIComponent('/teacher/leave/new')}`);
  };

  const updateFormData = (updates: Partial<LeaveFormData>) => {
    setFormData(prev => ({ ...prev, ...updates }));
  };

  const handleNext = () => {
    // Haptic feedback
    if ('vibrate' in navigator) {
      navigator.vibrate(10);
    }

    // Auto-advance from step 1 when type is selected
    if (currentStep === 1 && formData.type && (formData.type !== 'other' || formData.customTypeName.trim())) {
      setDirection(1);
      setCurrentStep(2);
    } else if (currentStep === 2 && formData.startDate && formData.endDate && !hasOverlap) {
      setDirection(1);
      setCurrentStep(3);
    } else if (currentStep === 3 && formData.reason.trim().length >= 10 && formData.contactAddress.trim()) {
      // Only advance to step 4 if signature is required
      if (requireSignature) {
        setDirection(1);
        setCurrentStep(4);
      }
    }
  };

  const handleBack = () => {
    if (currentStep > 1) {
      setDirection(-1);
      setCurrentStep(currentStep - 1);
    } else {
      router.back();
    }
  };

  // ปุ่ม "ยืนยันและส่ง" ทุกจุด: ตรวจข้อมูลแล้วเปิด modal แจ้งเตือนก่อน
  const handleSubmit = () => submitLeave(false);

  const handleConfirmNotice = () => {
    setNoticeOpen(false);
    submitLeave(true);
  };

  // confirmed = ผู้ใช้กด "รับทราบ" ใน modal แล้ว (ปุ่มลองอีกครั้งใน toast ส่งตรงโดยไม่ถามซ้ำ)
  const submitLeave = async (confirmed: boolean) => {
    if (submitting) return;

    // Validate
    if (!formData.type || !formData.startDate || !formData.endDate) {
      toast.error('กรุณากรอกข้อมูลให้ครบถ้วน', {
        description: 'ตรวจสอบว่าได้เลือกประเภทการลาและช่วงวันที่แล้ว'
      });
      return;
    }

    if (formData.type === 'other' && !formData.customTypeName.trim()) {
      toast.error('กรุณาระบุประเภทการลา', {
        description: 'ท่านเลือก "อื่นๆ" กรุณาระบุชื่อประเภทการลา'
      });
      return;
    }

    if (formData.reason.trim().length < 10) {
      toast.error('เหตุผลการลาสั้นเกินไป', {
        description: `กรุณากรอกอย่างน้อย 10 ตัวอักษร (ปัจจุบัน ${formData.reason.trim().length} ตัวอักษร)`
      });
      return;
    }

    if (formData.reason.trim().length > 60) {
      toast.error('เหตุผลการลายาวเกินไป', {
        description: `กรุณากรอกไม่เกิน 60 ตัวอักษร (ปัจจุบัน ${formData.reason.trim().length} ตัวอักษร)`
      });
      return;
    }

    if (!formData.contactAddress.trim()) {
      toast.error('กรุณากรอกที่อยู่ติดต่อระหว่างลา', {
        description: 'ระบุที่อยู่ที่สามารถติดต่อท่านได้ระหว่างวันลา'
      });
      return;
    }

    if (!formData.contactPhone || !formData.contactPhone.trim()) {
      toast.error('กรุณากรอกเบอร์โทรศัพท์', {
        description: 'ระบุเบอร์โทรศัพท์ที่สามารถติดต่อได้ระหว่างวันลา'
      });
      return;
    }

    // Validate phone format (more lenient - allow international format)
    const phoneDigits = formData.contactPhone.replace(/[\s\-\+\(\)]/g, '');
    if (!/^\d{8,11}$/.test(phoneDigits)) {
      toast.error('รูปแบบเบอร์โทรไม่ถูกต้อง', {
        description: 'กรุณากรอกเบอร์โทรศัพท์ที่ถูกต้อง (8-11 หลัก)'
      });
      return;
    }

    // Validate signature if required
    if (requireSignature && !formData.signatureDataUrl) {
      toast.error('กรุณาลงลายเซ็น', {
        description: 'ท่านต้องเซ็นลายเซ็นบนหน้าจอก่อนยื่นใบลา'
      });
      return;
    }

    if (!confirmed) {
      setNoticeOpen(true);
      return;
    }

    // Check online status before submitting
    if (!navigator.onLine) {
      toast.error('ไม่มีการเชื่อมต่ออินเทอร์เน็ต', {
        description: 'กรุณาตรวจสอบการเชื่อมต่อแล้วลองใหม่',
        duration: 5000,
        action: {
          label: 'ลองอีกครั้ง',
          onClick: () => submitLeave(true)
        }
      });
      return;
    }

    try {
      setSubmitting(true);

      // Check overlap first
      const overlapRes = await fetch('/api/teacher/leaves/check-overlap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startDate: formatDateForAPI(formData.startDate),
          endDate: formatDateForAPI(formData.endDate),
        }),
      });

      if (overlapRes.status === 401) {
        handleSessionExpired();
        return;
      }

      const overlapData = await overlapRes.json();

      if (overlapData.hasOverlap) {
        const overlapInfo = overlapData.overlappingLeaves?.[0];
        toast.error('ช่วงวันที่ทับซ้อนกับใบลาเดิม', {
          description: overlapInfo
            ? `ท่านมีใบลา ${overlapInfo.leaveNo || ''} อยู่แล้วในช่วงนี้ กรุณาเลือกวันอื่น`
            : 'กรุณาเลือกช่วงวันที่ไม่ทับซ้อนกับใบลาที่มีอยู่',
          duration: 5000
        });
        setSubmitting(false);
        return;
      }

      // Submit leave
      const submitBody = {
        type: formData.type,
        customTypeName: formData.type === 'other' ? formData.customTypeName : undefined,
        startDate: formatDateForAPI(formData.startDate),
        endDate: formatDateForAPI(formData.endDate),
        isHalfDay: formData.isHalfDay,
        halfDayPeriod: formData.halfDayPeriod,
        reason: formData.reason,
        contactAddress: formData.contactAddress,
        contactPhone: formData.contactPhone,
        signatureDataUrl: formData.signatureDataUrl || undefined,
      };

      const submitRes = await fetch('/api/teacher/leaves/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(submitBody),
      });

      if (submitRes.status === 401) {
        handleSessionExpired();
        return;
      }

      if (!submitRes.ok) {
        const error = await submitRes.json();
        let errorMessage = 'ไม่สามารถยื่นใบลาได้';
        let errorDescription = error.error || 'กรุณาลองอีกครั้ง หากปัญหายังคงอยู่ติดต่อฝ่ายบุคคล';

        // Specific error messages
        if (error.error?.includes('ย้อนหลัง')) {
          errorMessage = 'ไม่สามารถยื่นย้อนหลังได้';
          errorDescription = 'ท่านสามารถยื่นใบลาย้อนหลังได้ไม่เกิน 14 วัน';
        } else if (error.error?.includes('ทับซ้อน')) {
          errorMessage = 'ช่วงวันที่ทับซ้อนกับใบลาเดิม';
        } else if (error.error?.includes('โควตา') || error.error?.includes('เกิน')) {
          errorMessage = 'วันลาใกล้ถึงหรือเกินเกณฑ์';
          errorDescription = 'ท่านยังสามารถยื่นได้ แต่ควรปรึกษาฝ่ายบุคคล';
        }

        throw new Error(JSON.stringify({ message: errorMessage, description: errorDescription }));
      }

      const result = await submitRes.json();

      // Upload attachments (leave already created, so failures don't block submission)
      let failedUploads = 0;
      for (const file of formData.files) {
        try {
          const fd = new FormData();
          fd.append('file', file);
          const res = await fetch(`/api/teacher/leaves/${result.leave.id}/attachments`, {
            method: 'POST',
            body: fd,
          });
          if (!res.ok) failedUploads++;
        } catch {
          failedUploads++;
        }
      }
      if (failedUploads > 0) {
        toast.warning(`แนบไฟล์ไม่สำเร็จ ${failedUploads} ไฟล์`, {
          description: 'ใบลายื่นเรียบร้อยแล้ว กรุณาติดต่อฝ่ายบุคคลเพื่อส่งไฟล์เพิ่มเติม',
          duration: 6000,
        });
      }

      // Haptic success
      if ('vibrate' in navigator) {
        navigator.vibrate([10, 50, 10]);
      }

      // Clear draft
      localStorage.removeItem(STORAGE_KEY);

      toast.success('ยื่นใบลาสำเร็จ ✓', {
        description: `เลขที่ใบลา: ${result.leaveNo}`,
        duration: 4000,
      });

      router.push('/teacher?success=true');
    } catch (error: any) {
      console.error('Submit error:', error);

      // Parse structured error message
      let errorMsg = 'ไม่สามารถยื่นใบลาได้';
      let errorDesc = 'กรุณาลองอีกครั้ง หากปัญหายังคงอยู่ติดต่อฝ่ายบุคคล';

      try {
        const parsed = JSON.parse(error.message);
        if (parsed.message) errorMsg = parsed.message;
        if (parsed.description) errorDesc = parsed.description;
      } catch {
        // Fallback to plain message
        if (error.message && error.message !== 'Failed to fetch') {
          errorDesc = error.message;
        } else if (error.message === 'Failed to fetch') {
          errorMsg = 'ไม่สามารถเชื่อมต่อกับเซิร์ฟเวอร์';
          errorDesc = 'ตรวจสอบการเชื่อมต่ออินเทอร์เน็ต แล้วลองอีกครั้ง';
        }
      }

      toast.error(errorMsg, {
        description: errorDesc,
        duration: 5000,
        action: error.message === 'Failed to fetch' ? {
          label: '🔄 ลองอีกครั้ง',
          onClick: () => submitLeave(true)
        } : undefined
      });
      setSubmitting(false);
    }
  };

  const canProceed = () => {
    if (currentStep === 1) {
      return formData.type !== null && (formData.type !== 'other' || formData.customTypeName.trim().length > 0);
    }
    if (currentStep === 2) {
      return formData.startDate !== null && formData.endDate !== null && !hasOverlap;
    }
    if (currentStep === 3) {
      return (
        formData.reason.trim().length >= 10 &&
        formData.contactAddress.trim().length > 0 &&
        (formData.contactPhone?.trim().length ?? 0) >= 9
      );
    }
    if (currentStep === 4) {
      return formData.signatureDataUrl !== null;
    }
    return false;
  };

  const totalSteps = requireSignature ? 4 : 3;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      {/* Filling this form can take a while - warn before the session dies */}
      <SessionWarning sessionType="teacher" sessionCreatedAt={teacher.createdAt} />

      {/* Header */}
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 sticky top-0 z-10 shadow-lg shadow-slate-200/60 dark:shadow-slate-950/60">
        <div className="max-w-2xl mx-auto px-4 py-4">
          <div className="flex items-center justify-between mb-4">
            <button
              onClick={handleBack}
              disabled={submitting}
              className="p-2 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-all active:scale-95 disabled:opacity-50"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">
              ยื่นใบลา
            </h1>
            <div className="w-9" /> {/* Spacer */}
          </div>

          {/* Progress bar */}
          <div className="flex items-center gap-2">
            {Array.from({ length: totalSteps }, (_, i) => i + 1).map((step) => (
              <div
                key={step}
                className={`h-1 flex-1 rounded-full transition-colors ${
                  step <= currentStep
                    ? 'bg-orange-500'
                    : 'bg-slate-200 dark:bg-slate-700'
                }`}
              />
            ))}
          </div>

          <p className="text-sm text-slate-600 dark:text-slate-400 mt-2">
            ขั้นตอนที่ {currentStep} จาก {totalSteps}
          </p>
        </div>
      </header>

      {/* Content */}
      <main className="max-w-2xl mx-auto px-4 py-6 pb-32">
        <AnimatePresence mode="wait" custom={direction}>
          {currentStep === 1 && (
            <LeaveTypeStep
              key="step1"
              formData={formData}
              updateFormData={updateFormData}
              onNext={handleNext}
              direction={direction}
              showDesktopNext
              allowedTypes={TEACHER_LEAVE_TYPES}
              notice="การลาประเภทอื่นๆ กรุณาติดต่อกลุ่มบริหารงานบุคคล"
              iconOverrides={{
                sick: <Cross className="w-8 h-8 fill-current text-red-600 dark:text-red-400" strokeWidth={0} aria-hidden="true" />,
                personal: <CalendarClock className="w-8 h-8 text-blue-600 dark:text-blue-400" aria-hidden="true" />,
              }}
            />
          )}

          {currentStep === 2 && (
            <DateRangeStep
              key="step2"
              formData={formData}
              updateFormData={updateFormData}
              onNext={handleNext}
              direction={direction}
              onOverlapChange={setHasOverlap}
            />
          )}

          {currentStep === 3 && (
            <DetailsStep
              key="step3"
              formData={formData}
              updateFormData={updateFormData}
              onNext={handleNext}
              onSubmit={requireSignature ? handleNext : handleSubmit}
              submitting={submitting}
              requireSignature={requireSignature}
              direction={direction}
            />
          )}

          {currentStep === 4 && requireSignature && (
            <SignatureStep
              key="step4"
              formData={formData}
              updateFormData={updateFormData}
              onSubmit={handleSubmit}
              submitting={submitting}
              direction={direction}
            />
          )}
        </AnimatePresence>
      </main>

      {/* Bottom button (fixed on mobile) */}
      <div className="fixed bottom-0 left-0 right-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:hidden shadow-[0_-4px_16px_rgba(0,0,0,0.12)] dark:shadow-[0_-4px_16px_rgba(0,0,0,0.4)]">
        {currentStep === 4 && requireSignature ? (
          <button
            onClick={handleSubmit}
            disabled={!formData.signatureDataUrl || submitting}
            className="w-full py-3 bg-orange-500 hover:bg-orange-600 disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white rounded-lg font-semibold shadow-xl shadow-orange-500/40 hover:shadow-2xl hover:shadow-orange-500/50 transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:active:scale-100 disabled:shadow-none flex items-center justify-center gap-2"
          >
            {submitting ? (
              <>
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                <span>กำลังส่ง...</span>
              </>
            ) : (
              <>
                <Check className="w-5 h-5" />
                <span>ยืนยันและส่ง</span>
              </>
            )}
          </button>
        ) : (
          <button
            onClick={currentStep === 3 && !requireSignature ? handleSubmit : handleNext}
            disabled={!canProceed() || submitting}
            className="w-full py-3 bg-orange-500 hover:bg-orange-600 disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white rounded-lg font-semibold shadow-xl shadow-orange-500/40 hover:shadow-2xl hover:shadow-orange-500/50 transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:active:scale-100 disabled:shadow-none flex items-center justify-center gap-2"
          >
            {submitting ? (
              <>
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                <span>กำลังส่ง...</span>
              </>
            ) : (currentStep === 3 && !requireSignature) ? (
              <>
                <Check className="w-5 h-5" />
                <span>ยืนยันและส่ง</span>
              </>
            ) : (
              <>
                <span>ถัดไป</span>
                <ArrowRight className="w-5 h-5" />
              </>
            )}
          </button>
        )}
      </div>

      <SubmitNoticeDialog
        open={noticeOpen}
        onConfirm={handleConfirmNotice}
        onClose={() => setNoticeOpen(false)}
      />
    </div>
  );
}
