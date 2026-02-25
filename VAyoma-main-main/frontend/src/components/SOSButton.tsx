import { useState, useEffect } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Location, EmergencyContact } from '@/types';
import { triggerVibration, playAlarmSound } from '@/lib/sos';
import { generateSOSWithTrackingMessage } from '@/lib/live-tracking';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';

interface SOSButtonProps {
  location: Location | null;
  userName?: string;
}

// Declare Cordova SMS plugin type (from cordova-sms-plugin)
declare global {
  interface Window {
    cordova?: {
      plugins?: {
        sms?: {
          send: (
            phoneNumber: string | string[],
            message: string,
            options: { 
              replaceLineBreaks?: boolean; 
              android?: { intent: string } 
            },
            successCallback: () => void,
            errorCallback: (error: string) => void
          ) => void;
          hasPermission: (
            successCallback: (hasPermission: boolean) => void,
            errorCallback: (error: string) => void
          ) => void;
          requestPermission: (
            successCallback: () => void,
            errorCallback: (error: string) => void
          ) => void;
        };
      };
    };
  }
}

// Normalize phone number - keep only digits, preserve leading +
const normalizePhone = (phone: string): string => {
  const trimmed = phone.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^0-9]/g, '');
  return hasPlus ? `+${digits}` : digits;
};

// Check if Cordova SMS plugin is available
const isSmsPluginAvailable = (): boolean => {
  return !!(window.cordova?.plugins?.sms);
};

// Request SMS permission
const requestSmsPermission = (): Promise<boolean> => {
  return new Promise((resolve) => {
    if (!isSmsPluginAvailable()) {
      resolve(false);
      return;
    }
    
    window.cordova!.plugins!.sms!.hasPermission(
      (hasPermission) => {
        if (hasPermission) {
          resolve(true);
        } else {
          window.cordova!.plugins!.sms!.requestPermission(
            () => resolve(true),
            () => resolve(false)
          );
        }
      },
      () => resolve(false)
    );
  });
};

// Send SMS using Cordova SMS Plugin (automatic, no user interaction)
const sendSMSCordova = (phone: string, message: string): Promise<boolean> => {
  return new Promise((resolve) => {
    const cleanPhone = normalizePhone(phone);
    
    if (!isSmsPluginAvailable()) {
      console.warn('Cordova SMS plugin not available');
      resolve(false);
      return;
    }
    
    window.cordova!.plugins!.sms!.send(
      cleanPhone,
      message,
      {
        replaceLineBreaks: false,
        android: {
          intent: '' // Empty string = send directly without opening app (SEND mode)
        }
      },
      () => {
        console.log(`✅ SMS sent successfully to ${cleanPhone}`);
        resolve(true);
      },
      (error) => {
        console.error(`❌ SMS failed to ${cleanPhone}:`, error);
        resolve(false);
      }
    );
  });
};

// Send SMS to multiple contacts automatically
const sendSMSToAllContacts = async (phones: string[], message: string): Promise<number> => {
  // First request permission
  const hasPermission = await requestSmsPermission();
  if (!hasPermission) {
    console.error('SMS permission denied');
    return 0;
  }
  
  let successCount = 0;
  
  for (const phone of phones) {
    const success = await sendSMSCordova(phone, message);
    if (success) {
      successCount++;
    }
    // Small delay between messages to avoid rate limiting
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  
  return successCount;
};

// Fallback: Open SMS app with pre-filled message
const openSMSApp = (phones: string[], message: string): void => {
  const cleanPhones = phones.map(p => normalizePhone(p)).join(',');
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const separator = isIOS ? '&body=' : '?body=';
  window.location.href = `sms:${cleanPhones}${separator}${encodeURIComponent(message)}`;
};

// Make direct phone call
const makeDirectCall = (phone: string): void => {
  const cleanPhone = normalizePhone(phone);
  window.location.href = `tel:${cleanPhone}`;
};

const SOSButton = ({ location, userName = 'User' }: SOSButtonProps) => {
  const [isActive, setIsActive] = useState(false);
  const [contacts, setContacts] = useState<EmergencyContact[]>([]);
  const [primaryContact, setPrimaryContact] = useState<EmergencyContact | null>(null);

  // Fetch contacts from database
  useEffect(() => {
    const fetchContacts = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      const { data, error } = await supabase
        .from('emergency_contacts')
        .select('*')
        .eq('user_id', user.id)
        .order('is_primary', { ascending: false });

      if (!error && data) {
        const mappedContacts = data.map(c => ({
          id: c.id,
          name: c.name,
          phone: c.phone,
          relationship: c.relationship,
          isPrimary: c.is_primary,
        }));
        
        setContacts(mappedContacts);
        
        // Find primary contact (first one marked as primary, or first contact)
        const primary = mappedContacts.find(c => c.isPrimary);
        setPrimaryContact(primary || (mappedContacts.length > 0 ? mappedContacts[0] : null));
      }
    };

    fetchContacts();
  }, []);

  const handleSOS = async () => {
    if (!location) {
      toast.error('Location not available. Please enable GPS.');
      return;
    }

    if (contacts.length === 0) {
      toast.error('No emergency contacts saved. Please add contacts first.');
      return;
    }

    setIsActive(true);
    toast.error('🚨 SOS ACTIVATED!', { 
      duration: 5000,
      style: { background: '#dc2626', color: 'white' }
    });

    try {
      // 1. Trigger vibration
      await triggerVibration();
      
      // 2. Play alarm sound
      playAlarmSound();

      // 3. Generate SOS message with location
      const message = generateSOSWithTrackingMessage(location, userName);

      // 4. Get all phone numbers
      const phoneNumbers = contacts.map(c => c.phone);

      // 5. Send SMS to ALL contacts automatically using Cordova plugin
      toast.info(`📱 Sending SMS to ${contacts.length} contacts...`);
      
      let smsSent = false;
      
      if (isSmsPluginAvailable()) {
        // Native Android - use Cordova SMS plugin for automatic SMS
        const successCount = await sendSMSToAllContacts(phoneNumbers, message);
        smsSent = successCount > 0;
        
        if (smsSent) {
          toast.success(`✅ SMS sent to ${successCount}/${contacts.length} contacts!`);
        } else {
          toast.warning('SMS permission denied. Opening SMS app...');
        }
      }
      
      if (!smsSent) {
        // Fallback: Open SMS app with all contacts
        openSMSApp(phoneNumbers, message);
      }

      // 6. Make direct call to PRIMARY contact after SMS
      setTimeout(() => {
        if (primaryContact) {
          toast.info(`📞 Calling ${primaryContact.name}...`, {
            duration: 3000,
            style: { background: '#16a34a', color: 'white' }
          });
          makeDirectCall(primaryContact.phone);
        }
      }, 2500); // 2.5 second delay to ensure SMS is sent first

    } catch (error) {
      console.error('SOS error:', error);
      toast.error('SOS Alert! Calling emergency contact...');
      
      // Emergency fallback - at least try to call
      if (primaryContact) {
        makeDirectCall(primaryContact.phone);
      }
    }

    // Reset button state
    setTimeout(() => setIsActive(false), 8000);
  };

  return (
    <button
      onClick={handleSOS}
      disabled={isActive}
      data-testid="sos-button"
      className={`w-32 h-32 rounded-full gradient-sos text-white font-display font-bold text-xl shadow-2xl flex flex-col items-center justify-center transition-transform active:scale-95 ${
        isActive ? 'sos-pulse opacity-75' : ''
      }`}
    >
      <AlertTriangle className="w-10 h-10 mb-1" />
      {isActive ? 'SENDING...' : 'SOS'}
    </button>
  );
};

export default SOSButton;
