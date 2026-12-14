/** The M9 / M14 dialogs' text input and textarea classes (red border when the field has an error). */
export const inputClass = (error?: string) => `w-full h-11 md:h-10 px-3 text-sm text-nav-dark bg-white border rounded-lg focus:outline-none focus:ring-2 focus:ring-crx-green/20 focus:border-crx-green ${error ? 'border-red-500' : 'border-gray-300'}`;
export const textareaClass = (error?: string) => `${inputClass(error).replace('h-11 md:h-10', 'min-h-18 resize-y')} py-2.5`;
