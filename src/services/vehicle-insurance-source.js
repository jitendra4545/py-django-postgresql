import { AppError } from '../common/errors.js';

// The website books insurance from the selected physical vehicle. Class values
// are only an indicative fallback before a vehicle has been selected.
export async function vehicleInsuranceSource(fetchOne, klass, vehicleId) {
  if (!vehicleId) return klass;
  const insurance = await fetchOne(`SELECT v.id AS selected_vehicle_id,
      vi.half_insurance_amount,vi.half_insurance_text,vi.half_insurance_text_en,
      vi.half_insurance_text_de,vi.half_insurance_text_fr,
      vi.full_insurance_amount,vi.full_insurance_text,vi.full_insurance_text_en,
      vi.full_insurance_text_de,vi.full_insurance_text_fr
    FROM vehicles v LEFT JOIN vehicle_insurances vi ON vi.id=(
      SELECT MAX(insurance_row.id) FROM vehicle_insurances insurance_row
      WHERE insurance_row.vehicle_id=v.id)
    WHERE v.id=? AND v.vehicle_class_id=? AND v.deleted_at IS NULL AND v.status=1
    LIMIT 1`,[vehicleId,klass.id]);
  if (!insurance) throw new AppError(422,'VEHICLE_UNAVAILABLE','The selected vehicle is not offered for this class');
  return insurance;
}
